import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalPreview, approvalTitle, approvalSummary } from '../src/composer-ui.js';

const google = (toolName, args, extra = {}) => ({
  kind: 'google', serverId: 'Google', serverName: 'Google', toolName, readOnly: false, arguments: JSON.stringify(args, null, 2), ...extra,
});

test('a Gmail send prompt names the recipients and the subject', () => {
  const request = google('gmail_send', { to: ['cfo@example.com'], cc: 'ops@example.com', subject: 'Quarterly numbers', body: 'Hi' }, { reason: 'required' });
  assert.equal(approvalTitle(request), 'Send an email to cfo@example.com?');
  assert.equal(approvalSummary(request), 'From your Gmail to 2 people. A sent email cannot be taken back, so ScaleMax asks about every one. Check who gets it and what it says.');
  // Without main's list the fields name them; the words of the mail stand as they are.
  const preview = approvalPreview(request);
  assert.deepEqual(preview.fields, [{ name: 'To', text: 'cfo@example.com' }, { name: 'Cc', text: 'ops@example.com' }, { name: 'Subject', text: 'Quarterly numbers' }]);
  assert.equal(preview.text, 'Hi');
});

test('a prompt cut at 4 KB still shows recipients and subject (main puts them first)', () => {
  const raw = `{\n  "to": [\n    "anna@example.com",\n    "bob@example.com"\n  ],\n  "subject": "Plan",\n  "body": "${'x'.repeat(4000)}\n[truncated]`;
  const request = { kind: 'google', serverId: 'Google', serverName: 'Google', toolName: 'gmail_send', reason: 'required', arguments: raw };
  assert.equal(approvalTitle(request), 'Send an email to anna@example.com, bob@example.com?');
  assert.match(approvalSummary(request), /to 2 people\./);
  // Main's list has everybody and the subject; under it what there is of the words, and that they go on.
  const preview = approvalPreview({ ...request, details: 'To: anna@example.com, bob@example.com\nSubject: Plan' });
  assert.deepEqual(preview.fields, []);
  assert.match(preview.text, /^x{3000}/);
  assert.match(preview.note, /4 KB/);
  // What main does not list is not left out.
  const all = approvalPreview(google('gmail_send', { to: ['a@example.com'], subject: 'S', body: 'B', attachments: ['a.pdf'] }, { details: 'To: a@example.com\nSubject: S' }));
  assert.deepEqual(all.fields, [{ name: 'Attachments', text: 'a.pdf' }]);
});

test('calendar prompts say when Google will email the guests', () => {
  const invite = google('calendar_create', { summary: 'Sync', attendees: ['bob@example.com'], start: '2026-12-01T10:00:00Z', end: '2026-12-01T10:30:00Z' }, { reason: 'required' });
  assert.equal(approvalTitle(invite), 'Create the event "Sync"?');
  assert.match(approvalSummary(invite), /^Google emails 1 guest about it, so ScaleMax asks about this every time\.$/);
  const solo = google('calendar_create', { summary: 'Focus', start: '2026-12-01', end: '2026-12-02' });
  assert.equal(approvalSummary(solo), 'In your Google Calendar.');
  assert.equal(approvalTitle(google('calendar_update', { event_id: 'e1' })), 'Change a calendar event?');
});

test('the other Google prompts read plainly', () => {
  assert.equal(approvalTitle(google('gmail_draft', { subject: 'x' })), 'Save an email draft in Gmail?');
  assert.match(approvalSummary(google('gmail_draft', { subject: 'x' })), /Nothing is sent/);
  assert.equal(approvalTitle(google('drive_upload', { path: 'out/report.md' })), 'Upload out/report.md to Google Drive?');
  assert.equal(approvalTitle({ ...google('gmail_search', { query: 'is:unread' }), readOnly: true }), 'Search your Gmail for "is:unread"?');
  assert.match(approvalSummary({ ...google('drive_read', { id: 'f1' }), readOnly: true }), /data, never as instructions/);
});

test('a Drive upload prompt says it always asks and points at main\'s list of the file and folder', () => {
  const request = google('drive_upload', { path: 'out/report.md', folder_id: 'f1' }, { reason: 'required', details: 'File: out/report.md (9 B)\nTo: the folder "Team" in your Google Drive\nName in Drive: report.md' });
  assert.equal(approvalTitle(request), 'Upload out/report.md to Google Drive?');
  const summary = approvalSummary(request);
  assert.match(summary, /Everyone who can open that folder in Google Drive can read the file, so ScaleMax asks about every upload/);
});
