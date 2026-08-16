require('./utils/validateEnv')();
const http = require('http');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const app = require('./app');
const ChatService = require('./services/ChatService');
require('dotenv').config();

const PORT = process.env.PORT || 4000;
const server = http.createServer(app);

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
  : ['http://localhost:3000'];

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
  },
  // H-05 修正：限制單一 socket 封包大小（預設 1MB 過大，聊天訊息用不到）
  maxHttpBufferSize: 100 * 1024,
});

// H-05 修正：payload 驗證與訊息長度上限
const MAX_MESSAGE_LENGTH = 2000;
const isValidId = (v) => Number.isInteger(v) && v > 0;

// 讓 REST 路由（routes/chat.js）能透過 req.app.get('io') 廣播事件
app.set('io', io);

// ── JWT 握手驗證 ──────────────────────────────────────────
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) {
    return next(new Error('E004_UNAUTHORIZED'));
  }
  try {
    socket.user = jwt.verify(token, process.env.SECRET);
    next();
  } catch {
    next(new Error('E004_UNAUTHORIZED'));
  }
});

// ── 連線處理 ──────────────────────────────────────────────
io.on('connection', async (socket) => {
  const userId = socket.user.id;
  console.log(`[Socket] user ${userId} connected — socket ${socket.id}`);

  // 個人房間：REST 路由加入/退出群組時，用來同步該使用者所有連線的房間狀態
  socket.join(`user:${userId}`);

  // 自動加入使用者所屬的所有群組房間
  try {
    const groups = await ChatService.getUserGroups(userId);
    for (const group of groups) {
      socket.join(`group:${group.id}`);
    }
    console.log(`[Socket] user ${userId} joined ${groups.length} room(s)`);
  } catch (err) {
    console.error('[Socket] failed to join rooms', err.message);
  }

  // H-05 修正：per-socket 傳訊速率限制（10 秒內最多 20 則）
  const msgTimestamps = [];
  const allowMessage = () => {
    const now = Date.now();
    while (msgTimestamps.length && now - msgTimestamps[0] > 10_000) msgTimestamps.shift();
    if (msgTimestamps.length >= 20) return false;
    msgTimestamps.push(now);
    return true;
  };

  // ── 發送訊息 ──────────────────────────────────────────
  socket.on('send_group_message', async (payload, ack) => {
    try {
      // H-05 修正：payload 型別/長度驗證（groupId 必為正整數、content 必為字串且 ≤ 2000 字）
      const { groupId, content } = payload || {};
      if (!isValidId(groupId) || typeof content !== 'string' || !content.trim()) {
        return ack?.({ error: 'INVALID_PAYLOAD' });
      }
      if (content.length > MAX_MESSAGE_LENGTH) {
        return ack?.({ error: 'MESSAGE_TOO_LONG' });
      }
      if (!allowMessage()) {
        return ack?.({ error: 'E429_RATE_LIMIT' });
      }

      // 權限驗證：確認使用者在群組內
      const inGroup = await ChatService.isUserInGroup(userId, groupId);
      if (!inGroup) {
        return ack?.({ error: 'E005_FORBIDDEN' });
      }

      // 寫入資料庫（非同步）
      const msg = await ChatService.saveMessage(groupId, userId, content.trim());

      // 廣播給房間內所有人（含自己）
      io.to(`group:${groupId}`).emit('new_message', msg);

      ack?.({ ok: true, message: msg });
    } catch (err) {
      console.error('[Socket] send_group_message error', err.message);
      ack?.({ error: 'E000_INTERNAL_ERROR' });
    }
  });

  // ── 斷線重連補發 ──────────────────────────────────────
  socket.on('sync_messages', async (payload, ack) => {
    try {
      const { groupId, lastMessageId } = payload || {};
      if (!isValidId(groupId) || (lastMessageId != null && !isValidId(lastMessageId))) {
        return ack?.({ error: 'INVALID_PAYLOAD' });
      }

      const inGroup = await ChatService.isUserInGroup(userId, groupId);
      if (!inGroup) return ack?.({ error: 'E005_FORBIDDEN' });

      const messages = await ChatService.getGroupMessages(groupId, lastMessageId ?? null);
      ack?.({ ok: true, messages });
    } catch (err) {
      console.error('[Socket] sync_messages error', err.message);
      ack?.({ error: 'E000_INTERNAL_ERROR' });
    }
  });

  socket.on('disconnect', (reason) => {
    console.log(`[Socket] user ${userId} disconnected — ${reason}`);
  });
});

server.listen(PORT, () => {
  console.log(`Chat server running on http://localhost:${PORT}`);
});
