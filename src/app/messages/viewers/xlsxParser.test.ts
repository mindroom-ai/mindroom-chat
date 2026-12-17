// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { MAX_TABLE_TEXT_CHARS } from './tableData';
import { readXlsx } from './xlsxParser';
import { fixtureZip, workbookParts } from './zipFixture.test.shared';

const signal = () => new AbortController().signal;
const read = (parts: Readonly<Record<string, string>> = workbookParts) =>
  readXlsx(new NodeBlob([fixtureZip(parts)]) as unknown as Blob, signal());
const first = 'xl/worksheets/sheet1.xml';
const second = 'xl/worksheets/sheet2.xml';
const worksheet = (rows: string) =>
  `<s:worksheet xmlns:s="urn:test"><s:sheetData>${rows}</s:sheetData></s:worksheet>`;

describe('readXlsx', () => {
  it('resolves namespaced sheet relationships and parses worksheets only on selection', async () => {
    const workbook = await read({ ...workbookParts, [second]: '<broken>' });
    expect(workbook.sheets.map((sheet) => sheet.name)).toEqual(['Quarter 1', 'Quarter \u202e2']);
    await expect(workbook.readSheet(0, signal())).resolves.toEqual({
      headers: ['A', 'B'],
      rows: [['Revenue', '42']],
      truncated: false,
    });
    await expect(workbook.readSheet(1, signal())).rejects.toMatchObject({ code: 'invalid' });
  });

  it('follows a safe package relationship and reads sheets relative to that workbook', async () => {
    const workbook = await read({
      '_rels/.rels': `<Relationships>
        <Relationship Type="example/officeDocument" TargetMode="External" Target="ignore.xml"/>
        <Relationship Type="example/officeDocument" Target="../outside.xml"/>
        <Relationship Type="example/officeDocument" Target="/data/reports/quarter.xml"/>
      </Relationships>`,
      'data/reports/quarter.xml': workbookParts['xl/workbook.xml'],
      'data/reports/_rels/quarter.xml.rels': workbookParts['xl/_rels/workbook.xml.rels'],
      'data/reports/worksheets/sheet1.xml': workbookParts[first],
      [second]: workbookParts[second],
    });
    await expect(workbook.readSheet(0, signal())).resolves.toMatchObject({
      rows: [['Revenue', '42']],
    });
    await expect(workbook.readSheet(1, signal())).resolves.toMatchObject({ rows: [['Expenses']] });
  });

  it.each([true, false])(
    'reads strings and date styles outside xl/ (explicit targets: %s)',
    async (targeted) => {
      const directory = 'data/reports/';
      const strings = targeted ? 'assets/Strings.XML' : `${directory}sharedStrings.xml`;
      const styles = targeted ? `${directory}formats/CellStyles.xml` : `${directory}styles.xml`;
      const targets = targeted
        ? `<Relationship Type="example/sharedStrings" Target="/${strings}"/>
         <Relationship Type="example/styles" Target="formats/CellStyles.xml"/>`
        : '';
      const workbook = await read({
        '_rels/.rels': `<Relationships><Relationship Type="example/officeDocument" Target="${directory}quarter.xml"/></Relationships>`,
        [`${directory}quarter.xml`]: workbookParts['xl/workbook.xml'],
        [`${directory}_rels/quarter.xml.rels`]: `<Relationships>
        <Relationship Id="x" Type="example/worksheet" Target="sheet.xml"/>
        ${targets}
        <Relationship Type="example/sharedStrings" TargetMode="External" Target="ignore.xml"/>
        <Relationship Type="example/styles" TargetMode="External" Target="ignore.xml"/>
      </Relationships>`,
        [`${directory}ignore.xml`]: '<ignored/>',
        [`${directory}sheet.xml`]: worksheet(
          '<row><c t="s"><v>0</v></c><c s="1"><v>61</v></c></row>'
        ),
        [strings]: '<sst><si><t>Revenue</t></si></sst>',
        [styles]:
          '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
      });
      await expect(workbook.readSheet(0, signal())).resolves.toMatchObject({
        rows: [['Revenue', '1900-03-01']],
      });
    }
  );

  it('handles rich shared strings, ignores phonetics and formulas, and reads typed cached cells', async () => {
    const workbook = await read({
      ...workbookParts,
      'xl/sharedStrings.xml':
        '<sst><si><r><t>coffee</t></r><rPh><t>ignore</t></rPh><r><t xml:space="preserve"> break</t></r></si></sst>',
      [first]: worksheet(`<row r="2">
        <c r="B2" t="s"><v>0</v></c>
        <c t="b"><v>1</v></c>
        <c t="e"><v>#N/A</v></c>
        <c t="str"><f>"not shown"</f><v>cached</v></c>
        <c t="d"><v>2026-01-02T03:04:05Z</v></c>
        <c><f>1+2</f><v>1.0000000000000002</v></c>
        <c><f>1+2</f></c>
      </row><row r="300"><c r="J300"/></row>`),
    });
    await expect(workbook.readSheet(0, signal())).resolves.toMatchObject({
      headers: ['A', 'B', 'C', 'D', 'E', 'F', 'G'],
      rows: [
        Array(7).fill(''),
        ['', 'coffee break', 'TRUE', '#N/A', 'cached', '2026-01-02T03:04:05Z', '1'],
      ],
    });
  });

  it('uses UTC for both epochs and recognizes date formats without reading quoted literals', async () => {
    const styles =
      '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="[Red]yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="0 &quot;months&quot;"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>';
    const parts = {
      ...workbookParts,
      'xl/styles.xml': styles,
      [first]: worksheet(
        '<row><c s="1"><v>59</v></c><c s="1"><v>60</v></c><c s="2"><v>61.5</v></c><c s="3"><v>61</v></c></row>'
      ),
    };
    const legacy = await read(parts);
    await expect(legacy.readSheet(0, signal())).resolves.toMatchObject({
      rows: [['1900-02-28', '1900-02-28', '1900-03-01T12:00:00.000Z', '61']],
    });
    const mac = await read({
      ...parts,
      'xl/workbook.xml': workbookParts['xl/workbook.xml'].replace(
        '<w:sheets>',
        '<w:workbookPr date1904="1"/><w:sheets>'
      ),
      [first]: worksheet('<row><c s="1"><v>0</v></c></row>'),
    });
    await expect(mac.readSheet(0, signal())).resolves.toMatchObject({ rows: [['1904-01-01']] });
  });

  it('handles elapsed formats across styles but ignores escaped and unclosed bracket literals', async () => {
    const workbook = await read({
      ...workbookParts,
      'xl/styles.xml': `<styleSheet><numFmts>
        <numFmt numFmtId="164" formatCode="[hh]"/>
        <numFmt numFmtId="165" formatCode="[Red]0\\m"/>
        <numFmt numFmtId="166" formatCode="${'['.repeat(1000)}months"/>
      </numFmts><cellXfs><xf numFmtId="164"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/></cellXfs></styleSheet>`,
      [first]: worksheet(
        `<row>${[0, 1, 2, 3].map((i) => `<c s="${i}"><v>61</v></c>`).join('')}</row>`
      ),
    });
    await expect(workbook.readSheet(0, signal())).resolves.toMatchObject({
      rows: [['1900-03-01', '1900-03-01', '61', '61']],
    });
  });

  it('uses the last custom format for an ID and ignores formats without a finite ID', async () => {
    const workbook = await read({
      ...workbookParts,
      'xl/styles.xml': `<styleSheet><numFmts>
        <numFmt numFmtId="164" formatCode="0"/>
        <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
        <numFmt formatCode="yyyy-mm-dd"/>
        <numFmt numFmtId="bad" formatCode="yyyy-mm-dd"/>
      </numFmts><cellXfs><xf numFmtId="164"/><xf numFmtId="0"/><xf numFmtId="bad"/></cellXfs></styleSheet>`,
      [first]: worksheet(
        '<row><c s="0"><v>61</v></c><c s="1"><v>61</v></c><c s="2"><v>61</v></c></row>'
      ),
    });
    await expect(workbook.readSheet(0, signal())).resolves.toMatchObject({
      rows: [['1900-03-01', '61', '61']],
    });
  });

  it.each([
    [
      'a long custom format',
      `<numFmts><numFmt numFmtId="164" formatCode="${'y'.repeat(1025)}"/></numFmts>`,
    ],
    [
      'too many custom format entries, including duplicates and missing IDs',
      `<numFmts>${'<numFmt numFmtId="164" formatCode="0"/><numFmt/>'.repeat(513)}</numFmts>`,
    ],
    ['too many cell styles', `<cellXfs>${'<xf/>'.repeat(65_537)}</cellXfs>`],
  ])('rejects workbooks with %s', async (_, styles) => {
    await expect(
      read({ ...workbookParts, 'xl/styles.xml': `<styleSheet>${styles}</styleSheet>` })
    ).rejects.toMatchObject({ code: 'tooLarge' });
  });

  it.each(['A50001', 'GS2', 'GR50000'])(
    'truncates before allocating an excessive sparse rectangle: %s',
    async (coordinate) => {
      const workbook = await read({
        ...workbookParts,
        [first]: worksheet(`<row><c><v>1</v></c><c r="${coordinate}"><v>2</v></c></row>`),
      });
      await expect(workbook.readSheet(0, signal())).resolves.toEqual({
        headers: ['A'],
        rows: [['1']],
        truncated: true,
      });
    }
  );

  it.each([
    ['', false],
    ['<v>1</v>', true],
  ])('skips a far-right cell (%s) without dropping later rows', async (value, truncated) => {
    const workbook = await read({
      ...workbookParts,
      [first]: worksheet(
        `<row r="1"><c r="GS1" s="1">${value}</c></row><row r="2"><c r="A2"><v>42</v></c></row>`
      ),
    });
    await expect(workbook.readSheet(0, signal())).resolves.toEqual({
      headers: ['A'],
      rows: [[''], ['42']],
      truncated,
    });
  });

  it('charges the resolved length of each shared-string reference to the sheet text budget', async () => {
    const shared = 'x'.repeat(25_000);
    const previewRows = Math.floor(MAX_TABLE_TEXT_CHARS / shared.length);
    const ref = '<row><c t="s"><v>0</v></c></row>';
    const workbook = await read({
      ...workbookParts,
      'xl/sharedStrings.xml': `<sst><si><t>${shared}</t></si></sst>`,
      [first]: worksheet(ref.repeat(previewRows + 1)),
    });
    const sheet = await workbook.readSheet(0, signal());
    expect(sheet).toMatchObject({ headers: ['A'], truncated: true });
    expect(sheet.rows).toHaveLength(previewRows);
    expect(sheet.rows.at(-1)).toEqual([shared]);
  });

  it('rejects XML declarations before DOM parsing and refuses external-only sheet targets', async () => {
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    try {
      await expect(
        read({ ...workbookParts, 'xl/workbook.xml': '<!DOCTYPE workbook><workbook/>' })
      ).rejects.toMatchObject({ code: 'invalid' });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
    await expect(
      read({
        ...workbookParts,
        'xl/_rels/workbook.xml.rels':
          '<Relationships><Relationship Id="x" Type="example/worksheet" TargetMode="External" Target="https://example.invalid/sheet.xml"/></Relationships>',
      })
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  it('checks the 50-sheet cap and respects aborts before reading a worksheet', async () => {
    await expect(
      read({
        ...workbookParts,
        'xl/workbook.xml': `<workbook><sheets>${'<sheet name="x" id="x"/>'.repeat(51)}</sheets></workbook>`,
      })
    ).rejects.toMatchObject({ code: 'tooLarge' });
    const workbook = await read();
    const controller = new AbortController();
    controller.abort();
    await expect(workbook.readSheet(0, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
