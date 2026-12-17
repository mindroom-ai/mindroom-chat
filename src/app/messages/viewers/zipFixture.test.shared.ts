import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';

/** Tiny deterministic ZIP fixture writer; not used by the application. */
export function fixtureZip(
  parts: Readonly<Record<string, string>>,
  { deflate = false, descriptor = false } = {}
): Buffer<ArrayBuffer> {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(parts)) {
    const name = Buffer.from(path);
    const bytes = Buffer.from(text);
    const payload = deflate ? deflateRawSync(bytes) : bytes;
    const checksum = crc32(bytes);
    const flags = 0x800 | (descriptor ? 8 : 0);
    const method = deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(name.length, 26);
    const sizes = Buffer.alloc(12);
    sizes.writeUInt32LE(checksum, 0);
    sizes.writeUInt32LE(payload.length, 4);
    sizes.writeUInt32LE(bytes.length, 8);
    if (!descriptor) sizes.copy(local, 14);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(flags, 8);
    header.writeUInt16LE(method, 10);
    sizes.copy(header, 16);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    directory.push(header, name);
    files.push(local, name, payload);
    offset += local.length + name.length + payload.length;
    if (descriptor) {
      const sig = Buffer.from([0x50, 0x4b, 7, 8]);
      files.push(sig, sizes);
      offset += sig.length + sizes.length;
    }
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(
    directory.reduce((sum, part) => sum + part.length, 0),
    12
  );
  end.writeUInt32LE(offset, 16);
  const chunks = [...files, ...directory, end];
  const result = Buffer.alloc(chunks.reduce((sum, part) => sum + part.length, 0));
  let position = 0;
  for (const part of chunks) position += part.copy(result, position);
  return result;
}

export const workbookParts = {
  'xl/workbook.xml': `<w:workbook xmlns:w="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:link="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
    <w:sheets><w:sheet name="Quarter 1" sheetId="1" link:id="x"/><w:sheet name="Quarter &#x202E;2" sheetId="2" link:id="y"/></w:sheets>
  </w:workbook>`,
  'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="x" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
    <Relationship Id="y" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
  </Relationships>`,
  'xl/worksheets/sheet1.xml':
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Revenue</t></is></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>',
  'xl/worksheets/sheet2.xml':
    '<worksheet><sheetData><row><c t="inlineStr"><is><t>Expenses</t></is></c></row></sheetData></worksheet>',
};
