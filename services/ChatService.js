const db = require('../db');

class ChatService {
  /** 取得使用者參與的所有群組 */
  static async getUserGroups(userId) {
    const result = await db.query(
      `SELECT g.id, g.name, g.owner_id, g.created_at
       FROM groups g
       INNER JOIN chat_room_members m ON g.id = m.chat_room_id
       WHERE m.user_id = $1
       ORDER BY g.created_at DESC`,
      [userId]
    );
    return result.rows;
  }

  /** 確認使用者是否在指定群組內 */
  static async isUserInGroup(userId, groupId) {
    const result = await db.query(
      'SELECT 1 FROM chat_room_members WHERE user_id = $1 AND chat_room_id = $2',
      [userId, groupId]
    );
    return result.rowCount > 0;
  }

  /** 建立群組並將建立者加入 */
  static async createGroup(name, creatorId) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const groupResult = await client.query(
        'INSERT INTO groups (name, owner_id) VALUES ($1, $2) RETURNING id, name, owner_id, created_at',
        [name, creatorId]
      );
      const group = groupResult.rows[0];
      await client.query(
        'INSERT INTO chat_room_members (chat_room_id, user_id) VALUES ($1, $2)',
        [group.id, creatorId]
      );
      await client.query('COMMIT');
      return group;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** 依名稱模糊搜尋群組 */
  static async searchGroupsByName(name, limit = 20) {
    // M-07 修正：跳脫 ILIKE 萬用字元，避免使用者以 % / _ 改變搜尋語意
    const escaped = name.replace(/[\\%_]/g, '\\$&');
    const result = await db.query(
      `SELECT id, name, owner_id, created_at
       FROM groups
       WHERE name ILIKE '%' || $1 || '%'
       ORDER BY id
       LIMIT $2`,
      [escaped, limit]
    );
    return result.rows;
  }

  /** 加入群組（若已在群組內則忽略） */
  static async joinGroup(groupId, userId) {
    const groupExists = await db.query('SELECT 1 FROM groups WHERE id = $1', [groupId]);
    if (groupExists.rowCount === 0) {
      return { success: false, reason: 'GROUP_NOT_FOUND' };
    }
    await db.query(
      `INSERT INTO chat_room_members (chat_room_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (chat_room_id, user_id) DO NOTHING`,
      [groupId, userId]
    );
    return { success: true };
  }

  /** 退出群組，回傳是否真的有成員紀錄被移除 */
  static async leaveGroup(groupId, userId) {
    const result = await db.query(
      'DELETE FROM chat_room_members WHERE chat_room_id = $1 AND user_id = $2',
      [groupId, userId]
    );
    return result.rowCount > 0;
  }

  /** 確認使用者是否為群組建立者 */
  static async isGroupOwner(groupId, userId) {
    const result = await db.query(
      'SELECT 1 FROM groups WHERE id = $1 AND owner_id = $2',
      [groupId, userId]
    );
    return result.rowCount > 0;
  }

  /** 群組改名 */
  static async renameGroup(groupId, name) {
    const result = await db.query(
      'UPDATE groups SET name = $1 WHERE id = $2 RETURNING id, name, owner_id, created_at',
      [name, groupId]
    );
    return result.rows[0] || null;
  }

  /** 刪除群組（chat_room_members、messages 由 FK CASCADE 一併刪除） */
  static async deleteGroup(groupId) {
    const result = await db.query('DELETE FROM groups WHERE id = $1', [groupId]);
    return result.rowCount > 0;
  }

  /** 查詢使用者名稱（廣播事件用） */
  static async getUsername(userId) {
    const result = await db.query('SELECT username FROM users WHERE id = $1', [userId]);
    return result.rows[0]?.username || 'Unknown';
  }

  /** 寫入訊息到資料庫，並回傳含 senderName 的完整訊息 */
  static async saveMessage(groupId, senderId, content) {
    const result = await db.query(
      `INSERT INTO messages (chat_room_id, sender_id, content)
       VALUES ($1, $2, $3)
       RETURNING id, chat_room_id AS "groupId", sender_id AS "senderId", content, sent_at AS "sentAt"`,
      [groupId, senderId, content]
    );
    const msg = result.rows[0];

    const userResult = await db.query(
      'SELECT username FROM users WHERE id = $1',
      [senderId]
    );
    msg.senderName = userResult.rows[0]?.username || 'Unknown';
    return msg;
  }

  /** 讀取群組歷史訊息（支援 last_message_id 補發機制） */
  static async getGroupMessages(groupId, lastMessageId = null, limit = 50) {
    let query;
    let params;

    if (lastMessageId) {
      // 補發：只取 id > lastMessageId 的訊息
      query = `
        SELECT m.id, m.chat_room_id AS "groupId", m.sender_id AS "senderId",
               u.username AS "senderName", m.content, m.sent_at AS "sentAt"
        FROM messages m
        INNER JOIN users u ON u.id = m.sender_id
        WHERE m.chat_room_id = $1 AND m.id > $2
        ORDER BY m.sent_at ASC
        LIMIT $3`;
      params = [groupId, lastMessageId, limit];
    } else {
      // 初次載入：取最新 N 筆，再正序排列
      query = `
        SELECT * FROM (
          SELECT m.id, m.chat_room_id AS "groupId", m.sender_id AS "senderId",
                 u.username AS "senderName", m.content, m.sent_at AS "sentAt"
          FROM messages m
          INNER JOIN users u ON u.id = m.sender_id
          WHERE m.chat_room_id = $1
          ORDER BY m.sent_at DESC
          LIMIT $2
        ) sub
        ORDER BY "sentAt" ASC`;
      params = [groupId, limit];
    }

    const result = await db.query(query, params);
    return result.rows;
  }
}

module.exports = ChatService;
