const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const ChatService = require('../services/ChatService');
require('dotenv').config();

// H-05 修正：群組名稱與搜尋字串長度上限
const MAX_GROUP_NAME_LENGTH = 100;

/** JWT 驗證 Middleware */
const auth = (req, res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ message: '未授權', error: { code: 'E004_UNAUTHORIZED' } });
  }
  try {
    req.user = jwt.verify(header.split(' ')[1], process.env.SECRET);
    next();
  } catch {
    return res.status(401).json({ message: 'Token 無效或已過期', error: { code: 'E004_UNAUTHORIZED' } });
  }
};

/** GET /api/chat/groups — 取得目前使用者的群組列表 */
router.get('/groups', auth, async (req, res) => {
  try {
    const groups = await ChatService.getUserGroups(req.user.id);
    res.json({ message: '取得成功', data: { groups } });
  } catch (err) {
    console.error('GET /groups error', err);
    res.status(500).json({ message: '伺服器錯誤', error: { code: 'E000_INTERNAL_ERROR' } });
  }
});

/** POST /api/chat/groups — 建立群組 */
router.post('/groups', auth, async (req, res) => {
  const { name } = req.body;
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ message: '群組名稱不可為空', error: { code: 'E010_INVALID_INPUT' } });
  }
  if (name.trim().length > MAX_GROUP_NAME_LENGTH) {
    return res.status(400).json({ message: `群組名稱不可超過 ${MAX_GROUP_NAME_LENGTH} 字元`, error: { code: 'E010_INVALID_INPUT' } });
  }
  try {
    const group = await ChatService.createGroup(name.trim(), req.user.id);
    res.status(201).json({ message: '建立成功', data: { group } });
  } catch (err) {
    console.error('POST /groups error', err);
    res.status(500).json({ message: '伺服器錯誤', error: { code: 'E000_INTERNAL_ERROR' } });
  }
});

/** GET /api/chat/groups/search?name=xxx — 依名稱搜尋群組 */
router.get('/groups/search', auth, async (req, res) => {
  const name = (typeof req.query.name === 'string' ? req.query.name : '').trim();
  if (!name) {
    return res.status(400).json({ message: '請提供搜尋名稱', error: { code: 'E010_INVALID_INPUT' } });
  }
  if (name.length > MAX_GROUP_NAME_LENGTH) {
    return res.status(400).json({ message: '搜尋名稱過長', error: { code: 'E010_INVALID_INPUT' } });
  }
  try {
    const groups = await ChatService.searchGroupsByName(name);
    res.json({ message: '取得成功', data: { groups } });
  } catch (err) {
    console.error('GET /groups/search error', err);
    res.status(500).json({ message: '伺服器錯誤', error: { code: 'E000_INTERNAL_ERROR' } });
  }
});

/** POST /api/chat/groups/:id/join — 加入群組 */
router.post('/groups/:id/join', auth, async (req, res) => {
  const groupId = parseInt(req.params.id);
  if (isNaN(groupId)) {
    return res.status(400).json({ message: '無效的群組 ID', error: { code: 'E010_INVALID_INPUT' } });
  }
  try {
    const alreadyIn = await ChatService.isUserInGroup(req.user.id, groupId);
    const result = await ChatService.joinGroup(groupId, req.user.id);
    if (!result.success) {
      return res.status(404).json({ message: '群組不存在', error: { code: 'E011_NOT_FOUND' } });
    }

    // 讓該使用者已連線的 socket 立即加入房間，並通知群組成員（重複加入不重複廣播）
    const io = req.app.get('io');
    if (io && !alreadyIn) {
      const username = await ChatService.getUsername(req.user.id);
      io.in(`user:${req.user.id}`).socketsJoin(`group:${groupId}`);
      io.to(`group:${groupId}`).emit('user_joined', { groupId, userId: req.user.id, username });
    }

    res.json({ message: '加入成功', data: {} });
  } catch (err) {
    console.error('POST /groups/:id/join error', err);
    res.status(500).json({ message: '伺服器錯誤', error: { code: 'E000_INTERNAL_ERROR' } });
  }
});

/** DELETE /api/chat/groups/:id/leave — 退出群組 */
router.delete('/groups/:id/leave', auth, async (req, res) => {
  const groupId = parseInt(req.params.id);
  if (isNaN(groupId)) {
    return res.status(400).json({ message: '無效的群組 ID', error: { code: 'E010_INVALID_INPUT' } });
  }
  try {
    const left = await ChatService.leaveGroup(groupId, req.user.id);
    if (!left) {
      return res.status(404).json({ message: '你不在此群組中', error: { code: 'E011_NOT_FOUND' } });
    }

    const io = req.app.get('io');
    if (io) {
      const username = await ChatService.getUsername(req.user.id);
      io.in(`user:${req.user.id}`).socketsLeave(`group:${groupId}`);
      io.to(`group:${groupId}`).emit('user_left', { groupId, userId: req.user.id, username });
    }

    res.json({ message: '已退出群組', data: {} });
  } catch (err) {
    console.error('DELETE /groups/:id/leave error', err);
    res.status(500).json({ message: '伺服器錯誤', error: { code: 'E000_INTERNAL_ERROR' } });
  }
});

/** PUT /api/chat/groups/:id — 群組改名（限建立者） */
router.put('/groups/:id', auth, async (req, res) => {
  const groupId = parseInt(req.params.id);
  const { name } = req.body;
  if (isNaN(groupId)) {
    return res.status(400).json({ message: '無效的群組 ID', error: { code: 'E010_INVALID_INPUT' } });
  }
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ message: '群組名稱不可為空', error: { code: 'E010_INVALID_INPUT' } });
  }
  if (name.trim().length > MAX_GROUP_NAME_LENGTH) {
    return res.status(400).json({ message: `群組名稱不可超過 ${MAX_GROUP_NAME_LENGTH} 字元`, error: { code: 'E010_INVALID_INPUT' } });
  }
  try {
    const isOwner = await ChatService.isGroupOwner(groupId, req.user.id);
    if (!isOwner) {
      return res.status(403).json({ message: '僅群組建立者可改名', error: { code: 'E005_FORBIDDEN' } });
    }
    const group = await ChatService.renameGroup(groupId, name.trim());
    if (!group) {
      return res.status(404).json({ message: '群組不存在', error: { code: 'E011_NOT_FOUND' } });
    }

    const io = req.app.get('io');
    io?.to(`group:${groupId}`).emit('group_updated', { groupId, name: group.name });

    res.json({ message: '改名成功', data: { group } });
  } catch (err) {
    console.error('PUT /groups/:id error', err);
    res.status(500).json({ message: '伺服器錯誤', error: { code: 'E000_INTERNAL_ERROR' } });
  }
});

/** DELETE /api/chat/groups/:id — 刪除群組（限建立者） */
router.delete('/groups/:id', auth, async (req, res) => {
  const groupId = parseInt(req.params.id);
  if (isNaN(groupId)) {
    return res.status(400).json({ message: '無效的群組 ID', error: { code: 'E010_INVALID_INPUT' } });
  }
  try {
    const isOwner = await ChatService.isGroupOwner(groupId, req.user.id);
    if (!isOwner) {
      return res.status(403).json({ message: '僅群組建立者可刪除', error: { code: 'E005_FORBIDDEN' } });
    }

    // 先通知房間內成員，再刪除並清空房間
    const io = req.app.get('io');
    io?.to(`group:${groupId}`).emit('group_deleted', { groupId });

    const deleted = await ChatService.deleteGroup(groupId);
    if (!deleted) {
      return res.status(404).json({ message: '群組不存在', error: { code: 'E011_NOT_FOUND' } });
    }
    io?.in(`group:${groupId}`).socketsLeave(`group:${groupId}`);

    res.json({ message: '群組已刪除', data: {} });
  } catch (err) {
    console.error('DELETE /groups/:id error', err);
    res.status(500).json({ message: '伺服器錯誤', error: { code: 'E000_INTERNAL_ERROR' } });
  }
});

/** GET /api/chat/groups/:id/messages — 取得歷史訊息 */
router.get('/groups/:id/messages', auth, async (req, res) => {
  const groupId = parseInt(req.params.id);
  if (isNaN(groupId)) {
    return res.status(400).json({ message: '無效的群組 ID', error: { code: 'E010_INVALID_INPUT' } });
  }

  const inGroup = await ChatService.isUserInGroup(req.user.id, groupId);
  if (!inGroup) {
    return res.status(403).json({ message: '無權限存取此群組', error: { code: 'E005_FORBIDDEN' } });
  }

  const lastMessageId = req.query.last_message_id ? parseInt(req.query.last_message_id) : null;
  try {
    const messages = await ChatService.getGroupMessages(groupId, lastMessageId);
    res.json({ message: '取得成功', data: { messages } });
  } catch (err) {
    console.error('GET /groups/:id/messages error', err);
    res.status(500).json({ message: '伺服器錯誤', error: { code: 'E000_INTERNAL_ERROR' } });
  }
});

module.exports = router;
