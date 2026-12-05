/**
 * Lightweight, zero-dependency valid PDF 1.4 generator for ParikshaHub Admit Cards.
 * Produces real binary PDFs stored in S3/MinIO object storage and downloadable in any browser.
 */
export interface AdmitCardPdfData {
  cardId: string;
  version: number;
  candidateId: string;
  rollNumber: string;
  fullName: string;
  dateOfBirth: string;
  centreName: string;
  centreCode: string;
  district: string;
  shift: number;
  examDate: string;
  floorAssignment: string;
  scribeAssigned: boolean;
  photoHash: string;
  qrToken: string;
  verifyUrl: string;
  issuedAt: string;
}

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export function generateAdmitCardPdf(data: AdmitCardPdfData): Buffer {
  const lines = [
    'SAPTAGIRI STATE RECRUITMENT BOARD — PARIKSHAHUB',
    'OFFICIAL EXAMINATION ADMIT CARD',
    '------------------------------------------------------------',
    `Card ID: ${data.cardId}   |   Revision: v${data.version}`,
    `Candidate ID: ${data.candidateId}   |   Roll No: ${data.rollNumber}`,
    `Full Name: ${data.fullName}`,
    `Date of Birth: ${data.dateOfBirth}`,
    '------------------------------------------------------------',
    `Exam Centre: ${data.centreName} (${data.centreCode})`,
    `District: ${data.district}`,
    `Shift: Shift ${data.shift}   |   Date: ${data.examDate}`,
    `Floor / Seat: ${data.floorAssignment}   |   Scribe: ${data.scribeAssigned ? 'YES (Assigned)' : 'No'}`,
    '------------------------------------------------------------',
    `Photo Fingerprint (SHA-256): ${data.photoHash.slice(0, 32)}`,
    `Issued At: ${data.issuedAt}`,
    `Verify URL: ${data.verifyUrl}`,
    `Signed QR Token: ${data.qrToken.slice(0, 64)}...`,
    '------------------------------------------------------------',
    'NOTE: Any superseded or revoked admit card will show INVALID',
    'immediately upon QR scan at the examination centre gate.',
  ];

  const streamOps: string[] = [
    '0.06 0.30 0.51 rg',
    '40 740 532 55 re f',
    '1 1 1 rg',
    'BT /F1 15 Tf 55 770 Td (SAPTAGIRI STATE RECRUITMENT BOARD - PARIKSHAHUB) Tj ET',
    'BT /F1 10 Tf 55 752 Td (OFFICIAL ADMIT CARD  |  VERIFIABLE QR CREDENTIAL) Tj ET',
    '0.08 0.14 0.25 rg',
  ];

  let y = 710;
  for (const line of lines.slice(2)) {
    streamOps.push(`BT /F1 10 Tf 50 ${y} Td (${escapePdfText(line)}) Tj ET`);
    y -= 20;
  }

  // Draw decorative verification box at bottom
  streamOps.push('0.86 0.92 0.99 rg');
  streamOps.push('40 240 532 70 re f');
  streamOps.push('0.06 0.30 0.51 rg');
  streamOps.push(`BT /F1 9 Tf 52 290 Td (QR VERIFICATION TOKEN:) Tj ET`);
  streamOps.push(`BT /F1 8 Tf 52 272 Td (${escapePdfText(data.qrToken.slice(0, 88))}) Tj ET`);
  streamOps.push(`BT /F1 8 Tf 52 256 Td (${escapePdfText(data.qrToken.slice(88, 176))}) Tj ET`);

  const contentStream = streamOps.join('\n');
  const objects: string[] = [];

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  objects.push(
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n'
  );
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  objects.push(
    `5 0 obj\n<< /Length ${Buffer.byteLength(contentStream, 'utf8')} >>\nstream\n${contentStream}\nendstream\nendobj\n`
  );

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'utf8');
}
