/** A PDF of text pages in the standard Helvetica font, with a correct cross-reference table. */
export const textPdf = (pages: string[][]): Buffer<ArrayBuffer> => {
  const objects = [
    '',
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, page) => `${4 + page * 2} 0 R`).join(' ')}] /Count ${
      pages.length
    } >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  pages.forEach((lines, page) => {
    const text = lines
      .map(
        (line, row) => `BT /F1 ${row === 0 ? 20 : 11} Tf 56 ${740 - row * 18} Td (${line}) Tj ET`
      )
      .join('\n');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${
        5 + page * 2
      } 0 R >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`
    );
  });
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, id) => {
    if (id === 0) return 0;
    const offset = pdf.length;
    pdf += `${id} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  pdf += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('');
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
};
