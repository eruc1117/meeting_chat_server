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
});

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

  // ── 發送訊息 ──────────────────────────────────────────
  socket.on('send_group_message', async ({ groupId, content }, ack) => {
    // 基本驗證
    if (!groupId || !content || !content.trim()) {
      return ack?.({ error: 'INVALID_PAYLOAD' });
    }

    // 權限驗證：確認使用者在群組內
    const inGroup = await ChatService.isUserInGroup(userId, groupId);
    if (!inGroup) {
      return ack?.({ error: 'E005_FORBIDDEN' });
    }

    try {
      // 寫入資料庫（非同步）
      const msg = await ChatService.saveMessage(groupId, userId, content.trim());

      // 廣播給房間內所有人（含自己）
      io.to(`group:${groupId}`).emit('new_message', msg);

      ack?.({ ok: true, message: msg });
    } catch (err) {
      console.error('[Socket] saveMessage error', err.message);
      ack?.({ error: 'E000_INTERNAL_ERROR' });
    }
  });

  // ── 斷線重連補發 ──────────────────────────────────────
  socket.on('sync_messages', async ({ groupId, lastMessageId }, ack) => {
    const inGroup = await ChatService.isUserInGroup(userId, groupId);
    if (!inGroup) return ack?.({ error: 'E005_FORBIDDEN' });

    try {
      const messages = await ChatService.getGroupMessages(groupId, lastMessageId);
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
