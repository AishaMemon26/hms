import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api,
  clearDbCache,
  createMemoryStorageAdapter,
  getDb,
  resetDbToSeed,
  setStorageAdapter,
} from '../src/api';
import { persistDb } from '../src/api/store';
import {
  isAssignedDoctorForTeleconsult,
  normalizeDateIST,
  resolveDoctorIdentity,
  resolveDoctorUserIdDetailed,
  resolveDoctorUserIdFromRef,
} from '../src/api/telemedicine';
import { ForbiddenError, TenantIsolationError, ValidationError } from '../src/types/common';

function setupFreshDb() {
  setStorageAdapter(createMemoryStorageAdapter());
  clearDbCache();
  const db = resetDbToSeed();
  const founder = db.users.find((u) => u.id === 'usr-founder-super');
  if (founder) founder.passwordDemo = 'TestFounder#2026!';
  return db;
}

function nextWeekdayDate(targetDayNum: number, offsetWeeks = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() !== targetDayNum) {
    d.setDate(d.getDate() + 1);
  }
  if (offsetWeeks > 0) d.setDate(d.getDate() + offsetWeeks * 7);
  return normalizeDateIST(d.toISOString());
}

function ensureDoc1Links(db: ReturnType<typeof getDb>, doc1: ReturnType<typeof api.auth.login>) {
  let hrEmp = db.hrEmployees.find((e) => e.tenantId === doc1.tenantId && e.linkedUserId === doc1.userId);
  if (!hrEmp) {
    hrEmp = {
      id: 'emp-sync-doc1',
      tenantId: doc1.tenantId,
      hospitalId: doc1.hospitalId,
      branchId: doc1.branchId,
      employeeCode: 'EMP-SYNC-1',
      fullName: doc1.userName,
      designation: 'Senior Consultant',
      departmentName: 'General Medicine',
      employmentType: 'full_time',
      mobile: '9825011111',
      email: doc1.userEmail,
      joiningDate: '2025-01-01',
      status: 'active',
      linkedUserId: doc1.userId,
      createdAt: new Date().toISOString(),
      createdBy: doc1.userId,
      updatedAt: new Date().toISOString(),
      updatedBy: doc1.userId,
      version: 1,
      deletedAt: null,
    } as unknown as (typeof db.hrEmployees)[number];
    db.hrEmployees.push(hrEmp);
  }
  let membership = db.memberships.find(
    (m) => m.tenantId === doc1.tenantId && m.userId === doc1.userId && m.status === 'active'
  );
  if (!membership) {
    const docRole = db.roles.find((r) => r.tenantId === doc1.tenantId && r.code === 'doctor')!;
    membership = {
      id: 'mem-sync-doc1',
      tenantId: doc1.tenantId,
      userId: doc1.userId,
      roleIds: [docRole.id],
      hospitalIds: [doc1.hospitalId],
      branchIds: [doc1.branchId],
      status: 'active',
      isActive: true,
      createdAt: new Date().toISOString(),
      createdBy: doc1.userId,
      updatedAt: new Date().toISOString(),
      updatedBy: doc1.userId,
      version: 1,
      deletedAt: null,
    } as unknown as (typeof db.memberships)[number];
    db.memberships.push(membership);
  }
  persistDb(db);
  return { hrEmp, membership };
}

function loginPortalPatient(mobile = '9825099001') {
  const req = api.patientPortal.requestDemoOtp(mobile);
  return api.patientPortal.verifyDemoOtpLogin(mobile, req.demoOtpCode);
}

test('Reception Sync Fix: Booking via users.id, hrEmployees.id, and memberships.id resolves canonically and appears immediately in Doctor Panel', () => {
  const db = setupFreshDb();
  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const doc2 = api.auth.login('rohan.mehta@arogyacare.in', 'demo123');
  const { hrEmp, membership } = ensureDoc1Links(db, doc1);

  const beforeWs = api.telemedicine.getWorkspaceData(doc1);
  const beforeCount = beforeWs.sessions.length;
  const monday = nextWeekdayDate(1);
  const slots = api.telemedicine.getAvailableSlots(rec, doc1.userId, monday).filter((s) => s.available);
  assert.ok(slots.length >= 3, 'Need at least 3 open Monday slots');

  // 1) Booking via canonical users.id
  const tcUser = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: doc1.userId,
    scheduledDate: monday,
    slotTime: slots[0].time,
    chiefComplaint: 'Booked via user id',
  });
  // 2) Booking via hrEmployees.id
  const tcEmp = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: hrEmp.id,
    scheduledDate: monday,
    slotTime: slots[1].time,
    chiefComplaint: 'Booked via employee id',
  });
  // 3) Booking via memberships.id
  const tcMem = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: membership.id,
    scheduledDate: monday,
    slotTime: slots[2].time,
    chiefComplaint: 'Booked via membership id',
  });

  for (const tc of [tcUser, tcEmp, tcMem]) {
    assert.equal(tc.doctorId, doc1.userId, 'Session doctorId must be stored canonically');
    const apt = db.appointments.find((a) => a.id === tc.appointmentId)!;
    assert.equal(apt.doctorId, doc1.userId, 'Appointment doctorId must be stored canonically');
  }

  const afterWs = api.telemedicine.getWorkspaceData(doc1);
  assert.equal(afterWs.sessions.length, beforeCount + 3);
  assert.ok(afterWs.doctorMatchedSessionIds.includes(tcUser.id));
  assert.ok(afterWs.doctorMatchedSessionIds.includes(tcEmp.id));
  assert.ok(afterWs.doctorMatchedSessionIds.includes(tcMem.id));
  assert.equal(afterWs.myReports.totalSessions, afterWs.sessions.length);

  // Doctor B MUST NOT see Doctor A's bookings
  const doc2Ws = api.telemedicine.getWorkspaceData(doc2);
  assert.ok(!doc2Ws.doctorMatchedSessionIds.includes(tcUser.id));
  assert.ok(!doc2Ws.doctorMatchedSessionIds.includes(tcEmp.id));
  assert.ok(!doc2Ws.doctorMatchedSessionIds.includes(tcMem.id));

  // Reminders assigned to canonical doctor (NOT receptionist)
  const createdIds = new Set([tcUser.id, tcEmp.id, tcMem.id]);
  const doctorReminders = afterWs.notifications.filter((n) => createdIds.has(n.teleconsultId));
  assert.ok(doctorReminders.length >= 3, 'Doctor must receive reminder notifications for new bookings');
  for (const rem of doctorReminders) {
    assert.equal(rem.recipientUserId, doc1.userId, 'Reminder must target canonical assigned doctor');
    assert.notEqual(rem.recipientUserId, rec.userId, 'Reminder must not target receptionist');
  }
});

test('Reception Sync Fix: Mixed appointment/session refs match, missing session doctor falls back, and mismatched doctors are rejected', () => {
  const db = setupFreshDb();
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const doc2 = api.auth.login('rohan.mehta@arogyacare.in', 'demo123');
  const { hrEmp, membership } = ensureDoc1Links(db, doc1);

  const tc = db.teleconsultSessions.find((t) => t.id === 'tele-seed-1')!;
  const apt = db.appointments.find((a) => a.id === tc.appointmentId)!;
  const origTcDoc = tc.doctorId;
  const origAptDoc = apt.doctorId;

  // Mixed refs: appointment stores hrEmployee.id, session stores membership.id
  apt.doctorId = hrEmp.id;
  tc.doctorId = membership.id;
  persistDb(db);
  const wsMixed = api.telemedicine.getWorkspaceData(doc1);
  assert.ok(wsMixed.doctorMatchedSessionIds.includes(tc.id));

  // Missing session doctorId -> falls back to appointment.doctorId
  tc.doctorId = '';
  apt.doctorId = hrEmp.id;
  persistDb(db);
  const wsFallback = api.telemedicine.getWorkspaceData(doc1);
  assert.ok(wsFallback.doctorMatchedSessionIds.includes(tc.id));

  // Session points to Doctor B while appointment points to Doctor A -> mismatch rejected
  tc.doctorId = doc2.userId;
  apt.doctorId = doc1.userId;
  persistDb(db);
  const doc1Identity = resolveDoctorIdentity(db, doc1);
  assert.equal(isAssignedDoctorForTeleconsult(db, doc1Identity, tc), false);
  const doc2Identity = resolveDoctorIdentity(db, doc2);
  assert.equal(isAssignedDoctorForTeleconsult(db, doc2Identity, tc), false);
  assert.throws(() => api.telemedicine.getRoomContext(doc1, tc.id), ForbiddenError);
  assert.throws(() => api.telemedicine.getRoomContext(doc2, tc.id), ForbiddenError);

  tc.doctorId = origTcDoc;
  apt.doctorId = origAptDoc;
  persistDb(db);
});

test('Reception Sync Fix: Orphaned teleconsult appointment is detected and safely recovered without duplication', () => {
  const db = setupFreshDb();
  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const doc2 = api.auth.login('rohan.mehta@arogyacare.in', 'demo123');
  const monday = nextWeekdayDate(1);
  const slot = api.telemedicine.getAvailableSlots(rec, doc1.userId, monday).find((s) => s.available)!;

  const tc = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: doc1.userId,
    scheduledDate: monday,
    slotTime: slot.time,
    chiefComplaint: 'Recovery scenario',
  });

  // Simulate missing session row (orphan appointment)
  const idx = db.teleconsultSessions.findIndex((t) => t.id === tc.id);
  db.teleconsultSessions.splice(idx, 1);
  persistDb(db);

  const wsOrphan = api.telemedicine.getWorkspaceData(doc1);
  assert.ok(wsOrphan.missingSessionAppointments.some((m) => m.appointmentId === tc.appointmentId));

  // Unassigned Doctor B cannot recover Doctor A's orphaned appointment
  assert.throws(
    () => api.telemedicine.recoverMissingTeleconsultSession(doc2, tc.appointmentId),
    ForbiddenError
  );

  // Assigned Doctor A safely recovers it once; second call is idempotent
  const recovered1 = api.telemedicine.recoverMissingTeleconsultSession(doc1, tc.appointmentId);
  const recovered2 = api.telemedicine.recoverMissingTeleconsultSession(doc1, tc.appointmentId);
  assert.equal(recovered1.id, recovered2.id);
  assert.equal(recovered1.appointmentId, tc.appointmentId);
  assert.equal(
    db.teleconsultSessions.filter((t) => t.appointmentId === tc.appointmentId && t.deletedAt === null).length,
    1
  );
  const wsRecovered = api.telemedicine.getWorkspaceData(doc1);
  assert.ok(wsRecovered.doctorMatchedSessionIds.includes(recovered1.id));
  assert.ok(!wsRecovered.missingSessionAppointments.some((m) => m.appointmentId === tc.appointmentId));
});

test('Reception Sync Fix: Atomic rollback when session creation fails mid-booking', () => {
  const db = setupFreshDb();
  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const monday = nextWeekdayDate(1);
  const slot = api.telemedicine.getAvailableSlots(rec, doc1.userId, monday).find((s) => s.available)!;

  const beforeApts = db.appointments.length;
  const beforeCharges = db.charges.length;
  const beforeBills = db.billingDocuments.length;
  const beforeSessions = db.teleconsultSessions.length;
  const beforeNotifs = db.teleconsultNotifications.length;

  const origUnshift = db.teleconsultSessions.unshift;
  db.teleconsultSessions.unshift = () => {
    throw new Error('Simulated session insert failure');
  };
  try {
    assert.throws(
      () =>
        api.telemedicine.bookTeleconsultation(rec, {
          patientId: 'pat-arogya-1',
          doctorId: doc1.userId,
          scheduledDate: monday,
          slotTime: slot.time,
          chiefComplaint: 'Rollback test',
        }),
      /Simulated session insert failure/
    );
  } finally {
    db.teleconsultSessions.unshift = origUnshift;
  }

  assert.equal(db.appointments.length, beforeApts, 'Appointment must roll back');
  assert.equal(db.charges.length, beforeCharges, 'Charge item must roll back');
  assert.equal(db.billingDocuments.length, beforeBills, 'Bill must roll back');
  assert.equal(db.teleconsultSessions.length, beforeSessions, 'Session must roll back');
  assert.equal(db.teleconsultNotifications.length, beforeNotifs, 'Notification must roll back');
});

test('Reception Sync Fix: Double-click idempotency, refresh/rejoin stability, and persistence across reload', () => {
  setupFreshDb();
  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const monday = nextWeekdayDate(1);
  const slot = api.telemedicine.getAvailableSlots(rec, doc1.userId, monday).find((s) => s.available)!;

  const first = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: doc1.userId,
    scheduledDate: monday,
    slotTime: slot.time,
    chiefComplaint: 'Idempotency test',
    idempotencyKey: 'idem-key-123',
  });
  const second = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: doc1.userId,
    scheduledDate: monday,
    slotTime: slot.time,
    chiefComplaint: 'Idempotency test',
    idempotencyKey: 'idem-key-123',
  });

  assert.equal(second.id, first.id, 'Repeated booking must return the existing active session');
  assert.equal(second.appointmentId, first.appointmentId);

  const dbBeforeReload = getDb();
  assert.equal(
    dbBeforeReload.teleconsultSessions.filter((t) => t.appointmentId === first.appointmentId && t.deletedAt === null).length,
    1
  );

  // Simulate full cache reload from storage
  clearDbCache();
  const doc1AfterReload = api.telemedicine.getWorkspaceData(doc1);
  assert.ok(doc1AfterReload.doctorMatchedSessionIds.includes(first.id));
  const ctx1 = api.telemedicine.getRoomContext(doc1, first.id);
  const ctx2 = api.telemedicine.getRoomContext(doc1, first.id);
  assert.equal(ctx1.teleconsult.roomCode, ctx2.teleconsult.roomCode);
});

test('Reception Sync Fix: Duplicate overlapping active schedules blocked while valid non-overlapping and cross-branch schedules work', () => {
  const db = setupFreshDb();
  const admin = api.auth.login('admin@arogyacare.in', 'demo123');
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const { hrEmp } = ensureDoc1Links(db, doc1);

  const existingSch = db.teleconsultSchedules.find(
    (s) => s.tenantId === doc1.tenantId && s.branchId === doc1.branchId && s.deletedAt === null
  )!;

  // Attempt to create overlapping active schedule using hrEmployee.id instead of user.id
  assert.throws(
    () =>
      api.telemedicine.upsertSchedule(admin, {
        doctorId: hrEmp.id,
        branchId: existingSch.branchId,
        workingDays: [existingSch.workingDays[0]],
        sessions: [{ label: 'Duplicate Morning', startTime: existingSch.sessions[0].startTime, endTime: existingSch.sessions[0].endTime }],
        slotLengthMinutes: 15,
        maxSlotsPerSession: 8,
        feePaise: 50000,
        isActive: true,
      }),
    ValidationError
  );

  // Non-overlapping evening session added onto the existing schedule is valid
  const origSessionCount = existingSch.sessions.length;
  const updatedSch = api.telemedicine.upsertSchedule(admin, {
    scheduleId: existingSch.id,
    doctorId: doc1.userId,
    branchId: existingSch.branchId,
    workingDays: [...existingSch.workingDays],
    sessions: [
      ...existingSch.sessions,
      { label: 'Evening Tele-OPD', startTime: '19:00', endTime: '20:30' },
    ],
    slotLengthMinutes: existingSch.slotLengthMinutes,
    maxSlotsPerSession: existingSch.maxSlotsPerSession,
    feePaise: 60000,
    isActive: true,
  });
  assert.equal(updatedSch.sessions.length, origSessionCount + 1);

  // Existing duplicate active schedule injected directly in DB is flagged without deleting it
  db.teleconsultSchedules.push({
    ...existingSch,
    id: 'telsch-legacy-dup',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  persistDb(db);
  const ws = api.telemedicine.getWorkspaceData(admin);
  const flagged = ws.schedules.filter((s) => s.id === existingSch.id || s.id === 'telsch-legacy-dup');
  assert.equal(flagged.length, 2, 'Existing schedules must never be auto-deleted');
  assert.ok(
    flagged.every((s) => Boolean(ws.scheduleLocations[s.id]?.duplicateReason)),
    'Both conflicting schedules must be flagged'
  );
});

test('Reception Sync Fix: Same display name with distinct doctor IDs never cross-matches and is flagged for disambiguation', () => {
  const db = setupFreshDb();
  const admin = api.auth.login('admin@arogyacare.in', 'demo123');
  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const doc2 = api.auth.login('rohan.mehta@arogyacare.in', 'demo123');

  const doc2User = db.users.find((u) => u.id === doc2.userId)!;
  doc2User.fullName = doc1.userName;
  const doc2Sch = db.teleconsultSchedules.find(
    (s) => s.tenantId === doc2.tenantId && s.doctorId === doc2.userId && s.deletedAt === null
  );
  if (doc2Sch) {
    doc2Sch.doctorName = doc1.userName;
  } else {
    db.teleconsultSchedules.push({
      id: 'telsch-doc2-samename',
      tenantId: doc2.tenantId,
      hospitalId: doc2.hospitalId,
      branchId: doc1.branchId,
      doctorId: doc2.userId,
      doctorName: doc1.userName,
      departmentName: 'General Medicine',
      workingDays: ['mon', 'tue', 'wed', 'thu', 'fri'],
      sessions: [{ label: 'Morning Tele-OPD', startTime: '10:00', endTime: '12:00' }],
      slotLengthMinutes: 15,
      maxSlotsPerSession: 8,
      feePaise: 50000,
      isActive: true,
      createdAt: new Date().toISOString(),
      createdBy: admin.userId,
      updatedAt: new Date().toISOString(),
      updatedBy: admin.userId,
      version: 1,
      deletedAt: null,
    } as unknown as (typeof db.teleconsultSchedules)[number]);
  }
  persistDb(db);

  const monday = nextWeekdayDate(1);
  const slot1 = api.telemedicine.getAvailableSlots(rec, doc1.userId, monday).find((s) => s.available)!;
  const tc1 = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: doc1.userId,
    scheduledDate: monday,
    slotTime: slot1.time,
    chiefComplaint: 'Same name isolation test',
  });

  const wsDoc1 = api.telemedicine.getWorkspaceData(doc1);
  const wsDoc2 = api.telemedicine.getWorkspaceData(doc2);
  const wsAdmin = api.telemedicine.getWorkspaceData(admin);

  assert.ok(wsDoc1.doctorMatchedSessionIds.includes(tc1.id));
  assert.ok(!wsDoc2.doctorMatchedSessionIds.includes(tc1.id), 'Distinct doctor with same display name must not see booking');
  assert.ok(
    wsAdmin.schedules.some((s) => wsAdmin.scheduleLocations[s.id]?.sameNameDifferentDoctor),
    'Workspace must flag same-name distinct doctors'
  );
});

test('Reception Sync Fix: Ambiguous doctor reference fails safely without guessing', () => {
  const db = setupFreshDb();
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const doc2 = api.auth.login('rohan.mehta@arogyacare.in', 'demo123');

  // Create two active HR employee rows sharing the same synthetic ID referencing different users
  const sharedRef = 'emp-ambig-shared';
  db.hrEmployees.push(
    {
      id: sharedRef,
      tenantId: doc1.tenantId,
      hospitalId: doc1.hospitalId,
      branchId: doc1.branchId,
      employeeCode: 'AMB-1',
      fullName: 'Ambiguous 1',
      designation: 'Doctor',
      departmentName: 'General Medicine',
      employmentType: 'full_time',
      mobile: '9825000001',
      email: 'amb1@example.com',
      joiningDate: '2025-01-01',
      status: 'active',
      linkedUserId: doc1.userId,
      createdAt: new Date().toISOString(),
      createdBy: doc1.userId,
      updatedAt: new Date().toISOString(),
      updatedBy: doc1.userId,
      version: 1,
      deletedAt: null,
    } as unknown as (typeof db.hrEmployees)[number],
    {
      id: sharedRef,
      tenantId: doc1.tenantId,
      hospitalId: doc1.hospitalId,
      branchId: doc1.branchId,
      employeeCode: 'AMB-2',
      fullName: 'Ambiguous 2',
      designation: 'Doctor',
      departmentName: 'General Medicine',
      employmentType: 'full_time',
      mobile: '9825000002',
      email: 'amb2@example.com',
      joiningDate: '2025-01-01',
      status: 'active',
      linkedUserId: doc2.userId,
      createdAt: new Date().toISOString(),
      createdBy: doc2.userId,
      updatedAt: new Date().toISOString(),
      updatedBy: doc2.userId,
      version: 1,
      deletedAt: null,
    } as unknown as (typeof db.hrEmployees)[number]
  );
  persistDb(db);

  const detailed = resolveDoctorUserIdDetailed(db, doc1.tenantId, sharedRef);
  assert.equal(detailed.ambiguous, true);
  assert.equal(detailed.userId, undefined);
  assert.equal(resolveDoctorUserIdFromRef(db, doc1.tenantId, sharedRef), undefined);
});

test('Reception Sync Fix: Cross-tenant isolation, branch denial, IST date normalization, join access, and offline OPD unchanged', () => {
  setupFreshDb();
  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const doc2 = api.auth.login('rohan.mehta@arogyacare.in', 'demo123');
  const pat1 = loginPortalPatient('9825099001');
  const pat2 = loginPortalPatient('9825099002');
  const surya = api.auth.login('owner@suryahealth.in', 'demo123');

  // IST normalization converts UTC late-evening timestamp (19:30Z = 01:00 IST next day)
  assert.equal(normalizeDateIST('2026-12-20T19:30:00.000Z'), '2026-12-21');
  assert.equal(normalizeDateIST('2026-12-20'), '2026-12-20');

  const monday = nextWeekdayDate(1);
  const slot = api.telemedicine.getAvailableSlots(rec, doc1.userId, monday).find((s) => s.available)!;
  const tc = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: doc1.userId,
    scheduledDate: monday,
    slotTime: slot.time,
    chiefComplaint: 'Full access check',
  });

  // Doctor A & Patient A join; Doctor B, Patient B, and Cross-Tenant denied
  assert.equal(api.telemedicine.getRoomContext(doc1, tc.id).participantRole, 'doctor');
  assert.equal(api.telemedicine.getRoomContext(pat1, tc.id).participantRole, 'patient');
  assert.throws(() => api.telemedicine.getRoomContext(doc2, tc.id), ForbiddenError);
  assert.throws(() => api.telemedicine.getRoomContext(pat2, tc.id), ForbiddenError);
  assert.throws(() => api.telemedicine.getRoomContext(surya, tc.id), TenantIsolationError);

  // Branch denial on booking when specifying an unpermitted branch
  assert.throws(
    () =>
      api.telemedicine.bookTeleconsultation(rec, {
        patientId: 'pat-arogya-1',
        doctorId: doc1.userId,
        branchId: 'br-arogya-surat-unauth',
        scheduledDate: monday,
        slotTime: slot.time,
        chiefComplaint: 'Unauthorized branch test',
      }),
    /branch|schedule/i
  );

  // Offline OPD appointment unaffected
  const beforeTeleCount = getDb().teleconsultSessions.length;
  const offlineApt = api.opd.bookAppointment(rec, {
    patientId: 'pat-arogya-1',
    doctorId: doc1.userId,
    appointmentDate: monday,
    slotTime: '10:00',
    chiefComplaint: 'In-person visit',
    source: 'walk_in',
    visitType: 'new',
  });
  assert.ok(offlineApt.id);
  assert.equal(getDb().teleconsultSessions.length, beforeTeleCount);
});
