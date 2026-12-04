import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalTitle, approvalSummary } from '../src/composer-ui.js';

const google = (toolName, args, extra = {}) => ({
  kind: 'google', serverId: 'Google', serverName: 'Google', toolName, readOnly: false, arguments: JSON.stringify(args, null, 2), ...extra,
});

test('a Gmail send prompt names the recipients and the subject', () => {
  const request = google('gmail_send', { to: ['cfo@example.com'], cc: 'ops@example.com', subject: 'Quarterly numbers', body: 'Hi' }, { reason: 'required' });
  assert.equal(approvalTitle(request), 'Send an email to cfo@example.com?');
  const summary = approvalSummary(request);
  assert.match(summary, /send an email from your Gmail to 2 recipients with the subject "Quarterly numbers"/);
  assert.match(summary, /asks about every one, whatever the permission mode/);
});

test('a prompt cut at 4 KB still shows recipients and subject (main puts them first)', () => {
  const raw = `{\n  "to": [\n    "anna@example.com",\n    "bob@example.com"\n  ],\n  "subject": "Plan",\n  "body": "${'x'.repeat(4000)}\n[truncated]`;
  const request = { kind: 'google', serverId: 'Google', serverName: 'Google', toolName: 'gmail_send', reason: 'required', arguments: raw };
  assert.equal(approvalTitle(request), 'Send an email to anna@example.com, bob@example.com?');
  assert.match(approvalSummary(request), /to 2 recipients with the subject "Plan"/);
  // With main's uncut list, the summary points at it instead of quoting a cut version.
  const listed = approvalSummary({ ...request, details: 'To: anna@example.com, bob@example.com\nSubject: Plan' });
  assert.match(listed, /Every recipient and the subject are listed below, in full\./);
});

test('calendar prompts say when Google will email the guests', () => {
  const invite = google('calendar_create', { summary: 'Sync', attendees: ['bob@example.com'], start: '2026-12-01T10:00:00Z', end: '2026-12-01T10:30:00Z' }, { reason: 'required' });
  assert.equal(approvalTitle(invite), 'Create the event "Sync"?');
  assert.match(approvalSummary(invite), /with 1 guest\. Google emails the guests about it, so ScaleMax asks about this every time/);
  const solo = google('calendar_create', { summary: 'Focus', start: '2026-12-01', end: '2026-12-02' });
  assert.equal(approvalSummary(solo), 'The model wants to create an event on your Google Calendar.');
  assert.equal(approvalTitle(google('calendar_update', { event_id: 'e1' })), 'Change a calendar event?');
});

test('the other Google prompts read plainly', () => {
  assert.equal(approvalTitle(google('gmail_draft', { subject: 'x' })), 'Save an email draft in Gmail?');
  assert.match(approvalSummary(google('gmail_draft', { subject: 'x' })), /Nothing is sent/);
  assert.equal(approvalTitle(google('drive_upload', { path: 'out/report.md' })), 'Upload out/report.md to Google Drive?');
  assert.equal(approvalTitle({ ...google('gmail_search', { query: 'is:unread' }), readOnly: true }), 'Search your Gmail for "is:unread"?');
  assert.match(approvalSummary({ ...google('drive_read', { id: 'f1' }), readOnly: true }), /untrusted data/);
});

test('a Drive upload prompt says it always asks and points at main\'s list of the file and folder', () => {
  const request = google('drive_upload', { path: 'out/report.md', folder_id: 'f1' }, { reason: 'required', details: 'File: out/report.md (9 B)\nTo: the folder "Team" in your Google Drive\nName in Drive: report.md' });
  assert.equal(approvalTitle(request), 'Upload out/report.md to Google Drive?');
  const summary = approvalSummary(request);
  assert.match(summary, /asks about every upload, whatever the permission mode/);
  assert.match(summary, /The file, its size and where it goes are listed below, in full\./);
});
