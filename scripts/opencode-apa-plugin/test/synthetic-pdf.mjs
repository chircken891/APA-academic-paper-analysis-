import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export function pdf() {
  const stream = ['0.1 0.2 0.8 rg 50 550 40 80 re f', '0.5 g 120 550 40 120 re f',
    '0 g BT /F1 12 Tf 50 730 Td (Figure A. Group totals: 2 and 3.) Tj 0 -20 Td',
    '(The blue group was observed for three days and the grey group for four.) Tj 0 -20 Td',
    '(We compared the measurements from these two groups.) Tj ET'].join('\n');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream'];
  const positions = [0];
  let bytes = '%PDF-1.4\n';
  objects.forEach((obj, index) => { positions.push(bytes.length); bytes += (index+1)+' 0 obj\n'+obj+'\nendobj\n'; });
  const start = bytes.length;
  bytes += 'xref\n0 6\n0000000000 65535 f \n' + positions.slice(1).map(pos => String(pos).padStart(10,'0')+' 00000 n \n').join('');
  return Buffer.from(bytes + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) process.stdout.write(pdf());
