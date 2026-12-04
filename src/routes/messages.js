import { Router } from 'express';
import { query, getClient } from '../db/pool.js';
import { authRequired } from '../middleware/auth.js';
import { sendPush } from '../services/push.js';
import { logEvent } from '../services/journey.js';

const router = Router();
router.use(authRequired);

// Shape of the resource card we attach to a message when one is shared.
const SHARED_RESOURCE_JSON = `
  (SELECT json_build_object(
     'id', r.id, 'title', r.title, 'resource_type', r.resource_type,
     'thumbnail_url', r.thumbnail_url, 'content_url', r.content_url)
   FROM resources r WHERE r.id = m.shared_resource_id)`;

// List my conversations with last message preview
router.get('/conversations', async (req, res) => {
  const { rows } = await query(
    `SELECT c.id, c.created_at,
            (SELECT json_agg(json_build_object('id', u.id, 'name', u.display_name))
             FROM conversation_participants cp2
             JOIN users u ON u.id = cp2.user_id
             WHERE cp2.conversation_id = c.id) AS participants,
            (SELECT json_build_object('body', m.body, 'created_at', m.created_at, 'sender_id', m.sender_id)
             FROM messages m WHERE m.conversation_id = c.id
             ORDER BY m.created_at DESC LIMIT 1) AS last_message
     FROM conversations c
     JOIN conversation_participants cp ON cp.conversation_id = c.id
     WHERE cp.user_id = $1
     ORDER BY c.created_at DESC`,
    [req.user.sub]
  );
  res.json(rows);
});

// Start a conversation with a set of participant user IDs
router.post('/conversations', async (req, res) => {
  const { participant_ids } = req.body || {};
  if (!Array.isArray(participant_ids) || participant_ids.length === 0) {
    return res.status(400).json({ error: 'participant_ids required' });
  }
  const all = [...new Set([req.user.sub, ...participant_ids])];
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO conversations DEFAULT VALUES RETURNING id`
    );
    const convId = rows[0].id;
    for (const uid of all) {
      await client.query(
        `INSERT INTO conversation_participants (conversation_id, user_id) VALUES ($1,$2)`,
        [convId, uid]
      );
    }
    await client.query('COMMIT');
    res.status(201).json({ id: convId, participant_ids: all });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// Get messages in a conversation (must be a participant)
router.get('/conversations/:id/messages', async (req, res) => {
  const member = await query(
    `SELECT 1 FROM conversation_participants WHERE conversation_id=$1 AND user_id=$2`,
    [req.params.id, req.user.sub]
  );
  if (member.rowCount === 0) return res.status(403).json({ error: 'Not a participant' });

  const { before, limit } = req.query;
  const lim = Math.min(parseInt(limit) || 30, 100);
  const params = [req.params.id];
  let where = `WHERE m.conversation_id = $1`;
  if (before) { params.push(before); where += ` AND m.created_at < $${params.length}`; }
  params.push(lim);

  const { rows } = await query(
    `SELECT m.id, m.sender_id, m.body, m.created_at, m.shared_resource_id,
            ${SHARED_RESOURCE_JSON} AS shared_resource
     FROM messages m
     ${where} ORDER BY m.created_at DESC LIMIT $${params.length}`,
    params
  );
  res.json(rows.reverse());
});

// Send a message (REST fallback; real-time path is the WebSocket server)
// Accepts an optional shared_resource_id to attach a library resource as a card.
router.post('/conversations/:id/messages', async (req, res) => {
  const { body, shared_resource_id } = req.body || {};
  // A message must carry text OR a shared resource (or both).
  if (!body && !shared_resource_id) {
    return res.status(400).json({ error: 'body or shared_resource_id required' });
  }
  const member = await query(
    `SELECT 1 FROM conversation_participants WHERE conversation_id=$1 AND user_id=$2`,
    [req.params.id, req.user.sub]
  );
  if (member.rowCount === 0) return res.status(403).json({ error: 'Not a participant' });

  const { rows } = await query(
    `INSERT INTO messages (conversation_id, sender_id, body, shared_resource_id)
     VALUES ($1,$2,$3,$4) RETURNING *`,
    [req.params.id, req.user.sub, body || null, shared_resource_id || null]
  );

  // Attach the resource card to the response so the chat can render it immediately.
  let message = rows[0];
  if (shared_resource_id) {
    const sr = await query(
      `SELECT json_build_object(
         'id', id, 'title', title, 'resource_type', resource_type,
         'thumbnail_url', thumbnail_url, 'content_url', content_url) AS shared_resource
       FROM resources WHERE id=$1`,
      [shared_resource_id]
    );
    message = { ...message, shared_resource: sr.rows[0]?.shared_resource || null };
  }

  // Notify other participants + record to the Impact Transcript.
  const parts = await query(
    `SELECT user_id FROM conversation_participants WHERE conversation_id=$1 AND user_id != $2`,
    [req.params.id, req.user.sub]
  );
  const sender = await query(`SELECT display_name FROM users WHERE id=$1`, [req.user.sub]);
  // Graceful push text: real body if present, else a resource notice.
  const pushBody = body ? body.slice(0, 120) : 'Shared a resource';
  sendPush(parts.rows.map(p => p.user_id),
    sender.rows[0]?.display_name || 'New message', pushBody,
    { conversation_id: req.params.id });
  await logEvent(req.user.sub, 'message_sent', {
    objectType: 'conversation', objectId: req.params.id,
    metadata: shared_resource_id ? { shared_resource_id } : undefined });

  res.status(201).json(message);
});

export default router;
