import { describe, expect, it } from 'vitest';
import { docx, pdf, pptx, zip } from '../../../tests/helpers/fake-moodle.js';
import { ArtifactError, inspectFile, safeFilename } from './artifacts.js';
import { attachmentsOf, parseMeta, type RawPart } from './google/gmail-parse.js';

const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('file type and name come from the bytes, not from what the sender claims', () => {
  it('fixes missing and wrong extensions and generic types', () => {
    expect(inspectFile('Assignment 3', 'application/octet-stream', pdf(['x']))).toEqual({
      filename: 'Assignment 3.pdf',
      mimeType: 'application/pdf',
    });
    // a PPTX someone named .pdf: the name loses the false claim
    expect(inspectFile('lecture10.pdf', 'application/pdf', pptx([['Intro']]))).toEqual({
      filename: 'lecture10.pptx',
      mimeType: PPTX,
    });
    expect(inspectFile('Lab 3', '', docx(['Lab']))).toEqual({
      filename: 'Lab 3.docx',
      mimeType: DOCX,
    });
    expect(inspectFile('slides.pptx', 'application/vnd.ms-powerpoint', pptx([['a']]))).toEqual({
      filename: 'slides.pptx',
      mimeType: PPTX,
    });
  });

  it('keeps legitimate variants, archives, text and unknown types as they are', () => {
    const macro = 'application/vnd.ms-word.document.macroEnabled.12';
    expect(inspectFile('form.docm', macro, docx(['x']))).toEqual({
      filename: 'form.docm',
      mimeType: macro.toLowerCase(), // MIME types are case-insensitive
    });
    expect(inspectFile('starter.zip', 'application/zip', zip({ 'a.c': 'int main(){}' }))).toEqual({
      filename: 'starter.zip',
      mimeType: 'application/zip',
    });
    expect(inspectFile('code.pdf', 'application/pdf', zip({ 'a.c': 'x' })).filename).toBe(
      'code.zip',
    );
    expect(
      inspectFile('notes.txt', 'application/octet-stream', new TextEncoder().encode('hi')),
    ).toEqual({ filename: 'notes.txt', mimeType: 'text/plain' });
    expect(inspectFile('data.bin', 'application/x-thing', new Uint8Array([1, 2, 3]))).toEqual({
      filename: 'data.bin',
      mimeType: 'application/x-thing',
    });
  });

  it('refuses programs, whatever they are called', () => {
    const mz = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]);
    expect(() => inspectFile('Lecture.pdf', 'application/pdf', mz)).toThrow(ArtifactError);
    expect(() => inspectFile('setup.exe', 'text/plain', new TextEncoder().encode('x'))).toThrow(
      /executable/,
    );
    const apk = zip({ 'AndroidManifest.xml': '<x/>', 'classes.dex': 'x' });
    expect(() => inspectFile('app.zip', 'application/zip', apk)).toThrow(/executable/);
  });

  it('filenames cannot carry paths, control characters or hidden-file dots', () => {
    expect(safeFilename('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFilename('..\\..\\boot.ini')).toBe('_.._boot.ini');
    expect(safeFilename('a\u0000b\nc.pdf')).toBe('abc.pdf');
    expect(safeFilename('')).toBe('file');
    expect(safeFilename(`${'x'.repeat(200)}.pdf`)).toMatch(/^x+\.pdf$/);
    expect(safeFilename(`${'x'.repeat(200)}.pdf`)).toHaveLength(120);
  });
});

describe('Gmail attachments in nested MIME', () => {
  const h = (name: string, value: string) => ({ name, value });
  const payload: RawPart = {
    partId: '',
    mimeType: 'multipart/mixed',
    headers: [h('Content-Type', 'multipart/mixed; boundary=x'), h('Subject', 'Assignment 3')],
    parts: [
      {
        partId: '0',
        mimeType: 'multipart/related',
        parts: [
          {
            partId: '0.0',
            mimeType: 'multipart/alternative',
            parts: [
              { partId: '0.0.0', mimeType: 'text/plain', body: { data: 'aGk' } },
              { partId: '0.0.1', mimeType: 'text/html', body: { data: 'aGk' } },
            ],
          },
          {
            partId: '0.1',
            mimeType: 'image/png',
            filename: 'logo.png',
            headers: [h('Content-ID', '<logo>'), h('Content-Disposition', 'inline')],
            body: { attachmentId: 'att-logo', size: 900 },
          },
        ],
      },
      {
        partId: '1',
        mimeType: 'application/pdf',
        filename: '=?UTF-8?B?QXNzaWdubWVudCDihJYzLnBkZg==?=',
        headers: [h('Content-Disposition', 'attachment; filename="x.pdf"')],
        body: { attachmentId: 'att-1', size: 120_000 },
      },
      {
        partId: '2',
        mimeType: 'message/rfc822',
        filename: 'Fwd.eml',
        body: { size: 10 },
        parts: [
          {
            partId: '2.1',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            filename: 'CV.docx',
            body: { attachmentId: 'att-cv', size: 30_000 },
          },
        ],
      },
      {
        partId: '3',
        mimeType: 'text/csv',
        headers: [h('Content-Disposition', 'attachment')],
        body: { data: 'YSxiCjEsMg', size: 7 },
      },
    ],
  };

  it('finds every file at any depth, with a stable part reference, and marks embedded images', () => {
    const a = attachmentsOf(payload);
    expect(a.map((x) => [x.part, x.filename, x.inline])).toEqual([
      ['0.1', 'logo.png', true],
      ['1', 'Assignment №3.pdf', false],
      ['2.1', 'CV.docx', false],
      ['3', 'attachment-3', false], // no name given: still a file
    ]);
    expect(a.find((x) => x.part === '3')).toMatchObject({ attachmentId: null, data: 'YSxiCjEsMg' });
    expect(a.find((x) => x.part === '1')).toMatchObject({ attachmentId: 'att-1', data: null });
  });

  it('a search result (metadata only, no parts) still knows it has files', () => {
    const meta = parseMeta({
      id: 'm1',
      threadId: 't1',
      payload: { headers: [h('From', 'a@b.c'), h('Content-Type', 'multipart/mixed; b=1')] },
    });
    expect(meta.hasAttachments).toBe(true);
    const onlyLogo = parseMeta({
      id: 'm2',
      threadId: 't2',
      payload: { mimeType: 'multipart/related', parts: [payload.parts![0]!] },
    });
    expect(onlyLogo.hasAttachments).toBe(false);
  });
});
