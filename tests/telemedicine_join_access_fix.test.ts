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
  hasActiveMinorConsent,
  isAssignedDoctorForTeleconsult,
  resolveDoctorIdentity,
  resolveDoctorUserIdFromRef,
} from '../src/api/telemedicine';
import { ForbiddenError, TenantIsolationError, ValidationError } from '../src/types/common';

const EXPECTED_DENIAL_MESSAGE =
  'You are not authorized to join this appointment. Please contact hospital reception if you believe this is an error.';

function setupFreshDb() {
  setStorageAdapter(createMemoryStorageAdapter());
  clearDbCache();
  const db = resetDbToSeed();
  const founder = db.users.find((u) => u.id === 'usr-founder-super');
  if (founder) founder.passwordDemo = 'TestFounder#2026!';
  return db;
}

function nextWeekdayDate(targetDayNum: number): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() !== targetDayNum) {
    d.setDate(d.getDate() + 1);
  }
  return d.toISOString().slice(0, 10);
}

function loginPortalPatient(mobile = '9825099001') {
  const req = api.patientPortal.requestDemoOtp(mobile);
  return api.patientPortal.verifyDemoOtpLogin(mobile, req.demoOtpCode);
}

test('Teleconsult Access Fix: Booking creates one shared appointment & persistent room; Doctor A and Patient A join same room', () => {
  setupFreshDb();
  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const pat1 = loginPortalPatient('9825099001');
  const monday = nextWeekdayDate(1);

  const slot = api.telemedicine.getAvailableSlots(rec, 'usr-arogya-doc1', monday).find((s) => s.available)!;
  const booked = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: 'usr-arogya-doc1',
    scheduledDate: monday,
    slotTime: slot.time,
    chiefComplaint: 'Online follow-up review',
  });

  const db = getDb();
  const linkedApt = db.appointments.find((a) => a.id === booked.appointmentId && a.deletedAt === null);
  assert.ok(linkedApt, 'Backing OPD appointment must exist');
  assert.equal(linkedApt!.tenantId, booked.tenantId);
  assert.equal(linkedApt!.hospitalId, booked.hospitalId);
  assert.equal(linkedApt!.branchId, booked.branchId);
  assert.equal(linkedApt!.doctorId, booked.doctorId);
  assert.equal(linkedApt!.patientId, booked.patientId);
  assert.equal(
    db.teleconsultSessions.filter((t) => t.appointmentId === booked.appointmentId && t.deletedAt === null).length,
    1,
    'Exactly one shared consultation room should exist for the appointment'
  );

  // Doctor A and Patient A join by teleconsultId and appointmentId — same room every time
  const docCtx = api.telemedicine.getRoomContext(doc1, booked.id);
  const patCtx = api.telemedicine.getRoomContext(pat1, booked.id);
  const docCtxByApt = api.telemedicine.getRoomContext(doc1, booked.appointmentId);
  const patCtxByApt = api.telemedicine.getRoomContext(pat1, booked.appointmentId);

  assert.equal(docCtx.participantRole, 'doctor');
  assert.equal(patCtx.participantRole, 'patient');
  assert.equal(docCtx.teleconsult.id, patCtx.teleconsult.id);
  assert.equal(docCtx.teleconsult.appointmentId, patCtx.teleconsult.appointmentId);
  assert.equal(docCtx.teleconsult.roomCode, patCtx.teleconsult.roomCode);
  assert.equal(docCtxByApt.teleconsult.id, booked.id);
  assert.equal(patCtxByApt.teleconsult.id, booked.id);

  // Refresh / rejoin never creates duplicate rooms
  const docRejoin = api.telemedicine.getRoomContext(doc1, booked.id);
  assert.equal(docRejoin.teleconsult.roomCode, booked.roomCode);
  assert.equal(
    db.teleconsultSessions.filter((t) => t.appointmentId === booked.appointmentId && t.deletedAt === null).length,
    1
  );
});

test('Teleconsult Access Fix: Doctor identity resolves via hrEmployee.id, membership.id, and fallback Appointment.doctorId', () => {
  const db = setupFreshDb();
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const doc2 = api.auth.login('rohan.mehta@arogyacare.in', 'demo123');

  // Ensure HR employee link and membership exist for doc1
  let hrEmp = db.hrEmployees.find((e) => e.tenantId === doc1.tenantId && e.linkedUserId === doc1.userId);
  if (!hrEmp) {
    hrEmp = {
      id: 'emp-test-doc1-link',
      tenantId: doc1.tenantId,
      hospitalId: doc1.hospitalId,
      branchId: doc1.branchId,
      employeeCode: 'EMP-DOC-1',
      fullName: doc1.userName,
      designation: 'Senior Consultant',
      departmentName: 'General Medicine',
      employmentType: 'full_time',
      mobile: '9825011111',
      email: 'doctor@arogyacare.in',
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
  let membership = db.memberships.find((m) => m.tenantId === doc1.tenantId && m.userId === doc1.userId && m.status === 'active');
  if (!membership) {
    const docRole = db.roles.find((r) => r.tenantId === doc1.tenantId && r.code === 'doctor')!;
    membership = {
      id: 'mem-test-doc1-link',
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
  assert.ok(membership, 'Active membership for doc1 must exist');

  assert.equal(resolveDoctorUserIdFromRef(db, doc1.tenantId, doc1.userId), doc1.userId);
  assert.equal(resolveDoctorUserIdFromRef(db, doc1.tenantId, hrEmp.id), doc1.userId);
  assert.equal(resolveDoctorUserIdFromRef(db, doc1.tenantId, membership!.id), doc1.userId);

  const tc = db.teleconsultSessions.find((t) => t.id === 'tele-seed-1')!;
  const origDoctorId = tc.doctorId;

  // Case A: tc.doctorId stores hrEmployee.id instead of auth user.id
  tc.doctorId = hrEmp.id;
  persistDb(db);
  const docIdInfo = resolveDoctorIdentity(db, doc1);
  assert.equal(isAssignedDoctorForTeleconsult(db, docIdInfo, tc), true);
  assert.equal(api.telemedicine.getRoomContext(doc1, tc.id).participantRole, 'doctor');
  assert.throws(() => api.telemedicine.getRoomContext(doc2, tc.id), ForbiddenError);
  const ws = api.telemedicine.getWorkspaceData(doc1);
  assert.ok(ws.doctorMatchedSessionIds.includes(tc.id));

  // Case B: tc.doctorId stores membership.id
  tc.doctorId = membership!.id;
  persistDb(db);
  assert.equal(api.telemedicine.getRoomContext(doc1, tc.id).participantRole, 'doctor');

  // Case C: legacy tc.doctorId empty -> resolves via linked Appointment.doctorId
  tc.doctorId = '';
  const linkedApt = db.appointments.find((a) => a.id === tc.appointmentId)!;
  linkedApt.doctorId = hrEmp.id;
  persistDb(db);
  assert.equal(api.telemedicine.getRoomContext(doc1, tc.id).participantRole, 'doctor');

  // Restore seed doctorId
  tc.doctorId = origDoctorId;
  linkedApt.doctorId = origDoctorId;
  persistDb(db);
});

test('Teleconsult Access Fix: Join order works both ways (doctor first OR patient first)', () => {
  setupFreshDb();
  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const pat1 = loginPortalPatient('9825099001');
  const monday = nextWeekdayDate(1);
  const slot = api.telemedicine.getAvailableSlots(rec, 'usr-arogya-doc1', monday).find((s) => s.available)!;

  // Scenario 1: Doctor joins first (booked, doctorJoinedAt set) -> Patient joins later
  const tc1 = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: 'usr-arogya-doc1',
    scheduledDate: monday,
    slotTime: slot.time,
    chiefComplaint: 'Doctor-first test',
  });
  api.telemedicine.collectPreVisitPayment(pat1, tc1.id, { mode: 'upi', reference: 'UPI-DF-1' });
  api.telemedicine.sendDoctorReadyAlert(doc1, tc1.id);
  const docFirstCtx = api.telemedicine.getRoomContext(doc1, tc1.id);
  assert.ok(docFirstCtx.teleconsult.doctorJoinedAt);
  assert.equal(docFirstCtx.teleconsult.patientJoinedAt, undefined);

  api.telemedicine.capturePreConsultConsent(pat1, tc1.id, { language: 'en', accepted: true });
  const patAfterDoc = api.telemedicine.joinWaitingRoom(pat1, tc1.id);
  assert.equal(patAfterDoc.status, 'patient_waiting');
  assert.ok(patAfterDoc.doctorJoinedAt);
  assert.ok(patAfterDoc.patientJoinedAt);

  // Scenario 2: Patient joins first -> Doctor joins later
  const slot2 = api.telemedicine.getAvailableSlots(doc1, 'usr-arogya-doc1', monday).find((s) => s.available)!;
  const tc2 = api.telemedicine.bookTeleconsultation(pat1, {
    patientId: 'pat-arogya-1',
    doctorId: 'usr-arogya-doc1',
    scheduledDate: monday,
    slotTime: slot2.time,
    chiefComplaint: 'Patient-first test',
  });
  api.telemedicine.collectPreVisitPayment(pat1, tc2.id, { mode: 'upi', reference: 'UPI-PF-2' });
  api.telemedicine.capturePreConsultConsent(pat1, tc2.id, { language: 'en', accepted: true });
  const patFirst = api.telemedicine.joinWaitingRoom(pat1, tc2.id);
  assert.equal(patFirst.status, 'patient_waiting');
  assert.equal(patFirst.doctorJoinedAt, undefined);

  const started = api.telemedicine.confirmPatientIdentityAndStart(doc1, tc2.id, {
    confirmedName: 'Aarav Vyas',
    confirmedAgeYears: 61,
    confirmedUhid: 'AHM/2026-27/00001',
  });
  assert.equal(started.status, 'in_consultation');
  assert.ok(started.doctorJoinedAt);
  assert.ok(started.patientJoinedAt);
});

test('Teleconsult Access Fix: Doctor B, Patient B, and Cross-Tenant users receive clean friendly denial without internal IDs', () => {
  setupFreshDb();
  const doc2 = api.auth.login('rohan.mehta@arogyacare.in', 'demo123');
  const pat2 = loginPortalPatient('9825099002');
  const suryaDoc = api.auth.login('owner@suryahealth.in', 'demo123');

  // Doctor B denied with friendly message (no raw user/session IDs)
  assert.throws(
    () => api.telemedicine.getRoomContext(doc2, 'tele-seed-1'),
    (err: unknown) => {
      assert.ok(err instanceof ForbiddenError);
      assert.equal(err.message, EXPECTED_DENIAL_MESSAGE);
      assert.ok(!err.message.includes('usr-arogya-doc1'));
      assert.ok(!err.message.includes('pat-arogya-1'));
      return true;
    }
  );

  // Patient B denied with friendly message
  assert.throws(
    () => api.telemedicine.getRoomContext(pat2, 'tele-seed-1'),
    (err: unknown) => {
      assert.ok(err instanceof ForbiddenError);
      assert.equal(err.message, EXPECTED_DENIAL_MESSAGE);
      return true;
    }
  );

  // Cross-tenant user denied with TenantIsolationError
  assert.throws(
    () => api.telemedicine.getRoomContext(suryaDoc, 'tele-seed-1'),
    TenantIsolationError
  );
});

test('Teleconsult Access Fix: Authorized guardian allowed with normalized mobile & active minor consent; unauthorized guardian denied', () => {
  const db = setupFreshDb();
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const monday = nextWeekdayDate(1);

  // Minor patient sharing parent mobile with +91 formatting
  const minor = db.patients.find((p) => p.id === 'pat-arogya-minor-1' || p.id === 'pat-arogya-minor1');
  if (!minor) {
    // Seed a minor linked to pat-arogya-1 mobile 9825099001
    db.patients.push({
      id: 'pat-test-minor-1',
      tenantId: doc1.tenantId,
      hospitalId: doc1.hospitalId,
      branchId: doc1.branchId,
      uhid: 'AHM/2026-27/99901',
      fullName: 'Devansh Vyas',
      ageYears: 7,
      gender: 'male',
      mobile: '+91 98250 99001',
      guardianName: 'Aarav Vyas',
      consents: [
        {
          id: 'con-minor-test-1',
          type: 'treatment',
          status: 'active',
          givenAt: new Date().toISOString(),
          givenBy: 'Aarav Vyas',
        },
      ],
      status: 'active',
      createdAt: new Date().toISOString(),
      createdBy: doc1.userId,
      updatedAt: new Date().toISOString(),
      updatedBy: doc1.userId,
      version: 1,
      deletedAt: null,
    } as unknown as (typeof db.patients)[number]);
  }
  const targetMinor = db.patients.find((p) => p.id === (minor?.id ?? 'pat-test-minor-1'))!;
  targetMinor.mobile = '+91 98250 99001';
  targetMinor.ageYears = 7;
  targetMinor.guardianName = 'Aarav Vyas';
  // Ensure active minor consent exists in db.consents
  const existingConsent = db.consents.find(
    (c) => c.tenantId === doc1.tenantId && c.patientId === targetMinor.id && c.consentType === 'treatment' && c.deletedAt === null
  );
  if (existingConsent) {
    existingConsent.status = 'active';
  } else {
    db.consents.push({
      id: 'con-minor-active-test',
      tenantId: doc1.tenantId,
      hospitalId: doc1.hospitalId,
      branchId: doc1.branchId,
      patientId: targetMinor.id,
      consentType: 'treatment',
      status: 'active',
      grantedByName: 'Aarav Vyas',
      grantedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      createdBy: doc1.userId,
      updatedAt: new Date().toISOString(),
      updatedBy: doc1.userId,
      version: 1,
      deletedAt: null,
    } as unknown as (typeof db.consents)[number]);
  }
  persistDb(db);

  assert.equal(hasActiveMinorConsent(db, doc1.tenantId, targetMinor), true);

  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const slot = api.telemedicine.getAvailableSlots(rec, 'usr-arogya-doc1', monday).find((s) => s.available)!;
  const minorTc = api.telemedicine.bookTeleconsultation(rec, {
    patientId: targetMinor.id,
    doctorId: 'usr-arogya-doc1',
    scheduledDate: monday,
    slotTime: slot.time,
    chiefComplaint: 'Pediatric cough video review',
  });

  // Parent session authenticated via normalized mobile 9825099001 can access minor's room
  const parentSession = loginPortalPatient('9825099001');
  const guardianCtx = api.telemedicine.getRoomContext(parentSession, minorTc.id);
  assert.equal(guardianCtx.participantRole, 'patient');
  assert.equal(guardianCtx.teleconsult.patientId, targetMinor.id);

  // Unrelated patient cannot access minor's room
  const otherPat = loginPortalPatient('9825099002');
  assert.throws(() => api.telemedicine.getRoomContext(otherPat, minorTc.id), ForbiddenError);

  // Revoke minor consent in db.consents -> guardian is now blocked
  db.consents
    .filter((c) => c.tenantId === doc1.tenantId && c.patientId === targetMinor.id)
    .forEach((c) => {
      c.status = 'revoked';
    });
  persistDb(db);
  assert.equal(hasActiveMinorConsent(db, doc1.tenantId, targetMinor), false);
  assert.throws(() => api.telemedicine.getRoomContext(parentSession, minorTc.id), ForbiddenError);
});

test('Teleconsult Access Fix: Cancelled appointment cannot join waiting room; offline OPD appointment unaffected', () => {
  setupFreshDb();
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');
  const rec = api.auth.login('reception@arogyacare.in', 'demo123');
  const pat1 = loginPortalPatient('9825099001');
  const monday = nextWeekdayDate(1);
  const slot = api.telemedicine.getAvailableSlots(doc1, 'usr-arogya-doc1', monday).find((s) => s.available)!;

  const tc = api.telemedicine.bookTeleconsultation(rec, {
    patientId: 'pat-arogya-1',
    doctorId: 'usr-arogya-doc1',
    scheduledDate: monday,
    slotTime: slot.time,
    chiefComplaint: 'Cancel test',
  });
  api.telemedicine.collectPreVisitPayment(pat1, tc.id, { mode: 'upi', reference: 'UPI-CAN-1' });
  api.telemedicine.capturePreConsultConsent(pat1, tc.id, { language: 'en', accepted: true });
  api.telemedicine.completeOrCloseSession(doc1, tc.id, { outcome: 'cancelled', reasonOrNotes: 'Patient rescheduled' });

  assert.throws(() => api.telemedicine.joinWaitingRoom(pat1, tc.id), ValidationError);

  // Offline in-person OPD appointment booking remains completely unaffected
  const db = getDb();
  const beforeTeleCount = db.teleconsultSessions.length;
  const offlineApt = api.opd.bookAppointment(rec, {
    patientId: 'pat-arogya-1',
    doctorId: 'usr-arogya-doc1',
    appointmentDate: monday,
    slotTime: '10:00',
    chiefComplaint: 'In-person checkup',
    source: 'walk_in',
    visitType: 'new',
  });
  assert.ok(offlineApt.id);
  assert.equal(getDb().teleconsultSessions.length, beforeTeleCount, 'Offline OPD booking must not create teleconsult rooms');
});

test('Teleconsult Access Fix: Mobile-linked portal user resolves patient profile across normalized formats and multi-hospital membership', () => {
  const db = setupFreshDb();
  const doc1 = api.auth.login('doctor@arogyacare.in', 'demo123');

  // Simulate a portal user belonging primarily to another tenant but holding an active membership in doc1.tenantId
  const userId = 'usr-portal-multi-1';
  db.users.push({
    id: userId,
    tenantId: 'ten-surya',
    hospitalId: 'hosp-surya-1',
    branchId: 'br-surya-1',
    email: 'multi.patient@example.com',
    fullName: 'Aarav Vyas Portal',
    mobile: '+91-98250-99001',
    status: 'active',
    mfaEnabled: false,
    passwordDemo: 'demo123',
    createdAt: new Date().toISOString(),
    createdBy: doc1.userId,
    updatedAt: new Date().toISOString(),
    updatedBy: doc1.userId,
    version: 1,
    deletedAt: null,
  } as unknown as (typeof db.users)[number]);

  const portalRole = db.roles.find((r) => r.code === 'patient_portal')!;
  assert.ok(portalRole, 'patient_portal role must exist in seed DB');

  db.memberships.push({
    id: 'mem-portal-multi-1',
    tenantId: doc1.tenantId,
    userId,
    roleIds: [portalRole.id],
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
  } as unknown as (typeof db.memberships)[number]);

  // Also ensure pat-arogya-1 has unnormalized formatting
  const pat = db.patients.find((p) => p.id === 'pat-arogya-1')!;
  pat.mobile = '9825099001';
  persistDb(db);

  const multiSession = {
    tenantId: doc1.tenantId,
    hospitalId: doc1.hospitalId,
    branchId: doc1.branchId,
    allowedBranchIds: [doc1.branchId],
    userId,
    userName: 'Aarav Vyas Portal',
    userEmail: 'multi.patient@example.com',
    activeRoleId: portalRole.id,
    activeRoleCode: 'patient_portal' as const,
    activeRoleName: portalRole.name,
    availableRoleIds: [portalRole.id],
    isSuperAdmin: false,
    permissions: ['telemedicine.view', 'telemedicine.create', 'telemedicine.update'] as ('telemedicine.view' | 'telemedicine.create' | 'telemedicine.update')[],
    loginAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
  };

  const ctx = api.telemedicine.getRoomContext(multiSession, 'tele-seed-1');
  assert.equal(ctx.participantRole, 'patient');
  assert.equal(ctx.teleconsult.patientId, 'pat-arogya-1');
});
