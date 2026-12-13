import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { store, resetStore, getOrCreateUserChat } from './server/store.ts';
import { approveAndExecuteSafe, generateEnrollmentPdfBuffer } from './server/tools.ts';
import { runAcadexAgent, runAcadexAgentStream, summarizeSubjectNotes } from './server/agent.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '2mb' }));

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

// Auth routes
app.post('/api/auth/login', (req, res) => {
  const { identifier, password } = req.body || {};
  const cleanId = String(identifier || '').trim();
  const cleanPass = String(password || '').trim();

  let matchedUser = null;
  for (const account of store.users.values()) {
    if (account.username === cleanId || account.email.toLowerCase() === cleanId.toLowerCase()) {
      matchedUser = account;
      break;
    }
  }

  if (!matchedUser || matchedUser.password !== cleanPass) {
    res.status(401).json({ ok: false, error: 'بيانات الدخول غير صحيحة.' });
    return;
  }

  res.json({
    ok: true,
    user: {
      username: matchedUser.username,
      role: matchedUser.role,
      email: matchedUser.email,
    },
  });
});

app.post('/api/auth/forgot-password', (req, res) => {
  const { email } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();

  let matchedUser = null;
  for (const account of store.users.values()) {
    if (account.email.toLowerCase() === cleanEmail) {
      matchedUser = account;
      break;
    }
  }

  if (!matchedUser) {
    res.status(404).json({ ok: false, error: 'لم يتم العثور على حساب مرتبط بهذا البريد.' });
    return;
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  store.resetCodes.set(cleanEmail, { code, username: matchedUser.username });

  res.json({
    ok: true,
    previewCode: code,
    message: `لم يتم ضبط SMTP في البيئة؛ تم عرض كود التحقق للمعاينة. | كود التحقق: ${code}`,
  });
});

app.post('/api/auth/reset-password', (req, res) => {
  const { email, code, newPassword } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanCode = String(code || '').trim();
  const cleanNew = String(newPassword || '').trim();

  const saved = store.resetCodes.get(cleanEmail);
  if (!saved || saved.code !== cleanCode || cleanNew.length < 4) {
    res.status(400).json({ ok: false, error: 'الكود غير صحيح أو كلمة المرور قصيرة.' });
    return;
  }

  const account = store.users.get(saved.username);
  if (account) {
    account.password = cleanNew;
  }
  store.resetCodes.delete(cleanEmail);
  res.json({ ok: true, message: 'تم تحديث كلمة المرور بنجاح.' });
});

// State route
app.get('/api/state', (req, res) => {
  const username = String(req.query.username || '').trim();
  const role = String(req.query.role || 'student') === 'admin' ? 'admin' : 'student';
  const gov = String(req.query.gov || 'عمّان');

  const joinedSections = store.sections
    .map((s) => {
      const c = store.courses.find((course) => course.code === s.course_code);
      if (!c) return null;
      return {
        section_id: s.section_id,
        course_code: c.code,
        course_title: c.title,
        track_name: c.track_name,
        duration_weeks: c.duration_weeks,
        level: c.level,
        fee_jod: c.fee_jod,
        certificate_type: c.certificate_type,
        section_name: s.section_name,
        instructor: s.instructor || 'مجهول',
        training_mode: s.training_mode || 'حضوري',
        days_time: s.days_time,
        room: s.room,
        available_seats: s.available_seats,
        total_seats: s.total_seats,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => a.course_code.localeCompare(b.course_code) || a.section_id - b.section_id);

  const chatMessages = username ? getOrCreateUserChat(username, role, gov) : [];

  res.json({
    courses: store.courses,
    sections: joinedSections,
    students: store.students,
    approvals: store.approvals,
    enrollments: store.enrollments,
    settings: store.settings,
    chatMessages,
  });
});

// Chat routes
app.post('/api/chat', async (req, res) => {
  const { username, role, gov, studyMode, prefsText, message } = req.body || {};
  const cleanUser = String(username || '').trim();
  const cleanMsg = String(message || '').trim();
  const userRole = role === 'admin' ? 'admin' : 'student';
  const branch = String(gov || 'عمّان');

  if (!cleanUser || !cleanMsg) {
    res.status(400).json({ ok: false, error: 'الرسالة أو المستخدم غير صالح.' });
    return;
  }

  const history = getOrCreateUserChat(cleanUser, userRole, branch);
  const historyClean = history.map((m) => ({ role: m.role, content: m.content }));

  history.push({ role: 'user', content: cleanMsg, logs: [] });

  const roleTag = userRole === 'admin' ? 'المسؤول' : 'المتدرب';
  const contextPrefix =
    `[المتحدث: ${roleTag} (${cleanUser}) | الأكاديمية: ${store.settings.academy_name} | ` +
    `الفرع: ${branch} | الفترة: ${studyMode || 'مسائي'} | خيارات: ${prefsText || 'لا يوجد'} | السياسة: ${store.settings.academy_policy}]\n`;

  const agentResult = await runAcadexAgent(contextPrefix + cleanMsg, historyClean);

  history.push({
    role: 'assistant',
    content: agentResult.reply,
    logs: agentResult.tool_logs,
  });

  res.json({
    ok: !agentResult.error,
    reply: agentResult.reply,
    logs: agentResult.tool_logs,
    chatMessages: history,
  });
});

app.post('/api/chat/stream', async (req, res) => {
  const { username, role, gov, studyMode, prefsText, message } = req.body || {};
  const cleanUser = String(username || '').trim();
  const cleanMsg = String(message || '').trim();
  const userRole = role === 'admin' ? 'admin' : 'student';
  const branch = String(gov || 'عمّان');

  if (!cleanUser || !cleanMsg) {
    res.status(400).json({ ok: false, error: 'الرسالة أو المستخدم غير صالح.' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const history = getOrCreateUserChat(cleanUser, userRole, branch);
  const historyClean = history.map((m) => ({ role: m.role, content: m.content }));
  history.push({ role: 'user', content: cleanMsg, logs: [] });

  const roleTag = userRole === 'admin' ? 'المسؤول' : 'المتدرب';
  const contextPrefix =
    `[المتحدث: ${roleTag} (${cleanUser}) | الأكاديمية: ${store.settings.academy_name} | ` +
    `الفرع: ${branch} | الفترة: ${studyMode || 'مسائي'} | خيارات: ${prefsText || 'لا يوجد'} | السياسة: ${store.settings.academy_policy}]\n`;

  const agentResult = await runAcadexAgentStream(
    contextPrefix + cleanMsg,
    historyClean,
    (delta) => {
      res.write(`data: ${JSON.stringify({ type: 'delta', text: delta })}\n\n`);
    },
  );

  history.push({
    role: 'assistant',
    content: agentResult.reply,
    logs: agentResult.tool_logs,
  });

  res.write(
    `data: ${JSON.stringify({
      type: 'done',
      ok: !agentResult.error,
      chatMessages: history,
      toolUsed: agentResult.tool_logs.some((l) => 'tool' in l),
    })}\n\n`,
  );
  res.end();
});

app.post('/api/chat/clear', (req, res) => {
  const { username, role, gov } = req.body || {};
  const cleanUser = String(username || '').trim();
  const userRole = role === 'admin' ? 'admin' : 'student';
  const branch = String(gov || 'عمّان');
  if (!cleanUser) {
    res.status(400).json({ ok: false });
    return;
  }
  store.chatHistories.delete(cleanUser);
  const chatMessages = getOrCreateUserChat(cleanUser, userRole, branch);
  res.json({ ok: true, chatMessages });
});

// Subject Summarizer route
app.post('/api/summarize', async (req, res) => {
  const { subjectTitle, notes } = req.body || {};
  const cleanNotes = String(notes || '').trim();
  if (!cleanNotes) {
    res.status(400).json({ ok: false, error: 'أدخل نص المادة أو الملاحظات المراد تلخيصها.' });
    return;
  }
  const result = await summarizeSubjectNotes(String(subjectTitle || '').trim(), cleanNotes);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

// Admin Course & Section Creation
app.post('/api/courses', (req, res) => {
  const {
    code,
    title,
    track_name,
    duration_weeks,
    level,
    fee_jod,
    instructor,
    training_mode,
    section_name,
    days_time,
    room,
    total_seats,
  } = req.body || {};

  const cleanCode = String(code || '').trim().toUpperCase();
  const cleanTitle = String(title || '').trim();
  if (!cleanCode || !cleanTitle) {
    res.status(400).json({ ok: false, error: 'أدخل رمز الدورة واسمها.' });
    return;
  }

  const existingCourse = store.courses.find((c) => c.code === cleanCode);
  if (existingCourse) {
    existingCourse.title = cleanTitle;
    existingCourse.level = String(level || 'مبتدئ');
    existingCourse.fee_jod = Number(fee_jod ?? 75);
    existingCourse.duration_weeks = Number(duration_weeks ?? 6);
    existingCourse.track_name = String(track_name || 'قواعد البيانات والبيانات');
    existingCourse.certificate_type = 'شهادة إتمام معتمدة';
  } else {
    store.courses.push({
      course_id: store.nextIds.course++,
      code: cleanCode,
      title: cleanTitle,
      level: String(level || 'مبتدئ'),
      fee_jod: Number(fee_jod ?? 75),
      duration_weeks: Number(duration_weeks ?? 6),
      track_name: String(track_name || 'قواعد البيانات والبيانات'),
      certificate_type: 'شهادة إتمام معتمدة',
    });
  }

  const seats = Math.max(1, Number(total_seats ?? 30));
  store.sections.push({
    section_id: store.nextIds.section++,
    course_code: cleanCode,
    section_name: String(section_name || 'شعبة مسائية A').trim(),
    days_time: String(days_time || 'أحد وثلاثاء | 18:00 - 20:00').trim(),
    room: String(room || 'مختبر التدريب 1').trim(),
    total_seats: seats,
    available_seats: seats,
    instructor: String(instructor || 'مجهول').trim() || 'مجهول',
    training_mode: String(training_mode || 'حضوري'),
  });

  res.json({ ok: true, message: 'تمت إضافة الدورة والشعبة بنجاح.' });
});

// Admin Student Update
app.put('/api/students/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const student = store.students.find((s) => s.student_code === code);
  if (!student) {
    res.status(404).json({ ok: false, error: 'المتدرب غير موجود.' });
    return;
  }

  const { student_category, track_or_major, course_goal, payment_status, attendance_rate } = req.body || {};
  if (student_category !== undefined) student.student_category = String(student_category);
  if (track_or_major !== undefined) student.track_or_major = String(track_or_major);
  if (course_goal !== undefined) student.course_goal = String(course_goal);
  if (payment_status !== undefined) student.payment_status = String(payment_status);
  if (attendance_rate !== undefined) student.attendance_rate = Number(attendance_rate);

  res.json({ ok: true, message: 'تم تحديث بيانات المتدرب.' });
});

// Admin Approvals & Receipts
app.post('/api/approvals/:id/approve', (req, res) => {
  const approvalId = Number(req.params.id);
  const result = approveAndExecuteSafe(approvalId);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

app.post('/api/approvals/:id/reject', (req, res) => {
  const approvalId = Number(req.params.id);
  const appr = store.approvals.find((a) => a.approval_id === approvalId);
  if (!appr) {
    res.status(404).json({ ok: false, error: 'طلب الموافقة غير موجود.' });
    return;
  }
  appr.status = 'REJECTED';
  res.json({ ok: true, message: 'تم رفض الطلب.' });
});

app.get('/api/receipts/:enrollmentId/pdf', async (req, res) => {
  const enrollmentId = Number(req.params.enrollmentId);
  const enrollment = store.enrollments.find((e) => e.enrollment_id === enrollmentId);
  if (!enrollment) {
    res.status(404).json({ error: 'الإيصال غير موجود.' });
    return;
  }
  try {
    const pdfBuf = await generateEnrollmentPdfBuffer(enrollmentId);
    if (!pdfBuf) {
      res.status(404).json({ error: 'تعذر توليد الإيصال.' });
      return;
    }
    const filename = `acadex_receipt_approval_${enrollment.approval_id}_${enrollment.student_code}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pdfBuf);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'PDF generation failed' });
  }
});

// Admin Settings & Reset
app.put('/api/settings', (req, res) => {
  const { academy_name, academy_policy, menu_labels } = req.body || {};
  if (typeof academy_name === 'string' && academy_name.trim()) {
    store.settings.academy_name = academy_name.trim();
  }
  if (typeof academy_policy === 'string') {
    store.settings.academy_policy = academy_policy;
  }
  if (menu_labels && typeof menu_labels === 'object') {
    store.settings.menu_labels = {
      ...store.settings.menu_labels,
      ...menu_labels,
    };
  }
  res.json({ ok: true, settings: store.settings });
});

app.post('/api/admin/reset-db', (_req, res) => {
  resetStore();
  res.json({ ok: true, message: 'تم إعادة بناء قاعدة البيانات وإضافة المواد الثمانية.' });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(3000, '0.0.0.0', () => {
    console.log('acadex server running on http://0.0.0.0:3000');
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
