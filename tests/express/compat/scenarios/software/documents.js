/* pdfkit, exceljs, csv-stringify and csv-parse: documents written into the response as they are made, a CSV read from the request as it comes */
const { pipeline } = require('stream');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { parse } = require('csv-parse');
const { stringify } = require('csv-stringify');
const express = require('express');

module.exports = async (t) => {
    const rows = Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `name ${i}`, note: i % 3 ? 'plain' : 'with "quotes", größer' }));
    const app = express();
    app.get('/invoice.pdf', (req, res) => {
        /* not compressed: the bytes depend on the zlib of the engine */
        const doc = new PDFDocument({ compress: false, info: { Title: 'Invoice' } });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename=invoice.pdf');
        doc.pipe(res);
        for (let page = 1; page <= 3; page++) {
            if (page > 1) doc.addPage();
            doc.fontSize(20).text(`Invoice, page ${page}`, 100, 100).moveDown().fontSize(10).text('Lorem ipsum '.repeat(200));
        }
        doc.end();
    });
    app.get('/report.xlsx', async (req, res) => {
        res.type('xlsx').attachment('report.xlsx');
        const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: false, useSharedStrings: true, zip: { store: true } });
        const sheet = workbook.addWorksheet('Rows');
        sheet.columns = [{ header: 'Id', key: 'id' }, { header: 'Name', key: 'name' }, { header: 'Note', key: 'note' }];
        for (const row of rows.slice(0, 500)) sheet.addRow(row).commit();
        sheet.commit();
        await workbook.commit();
        t.record('workbook', { ended: res.writableEnded });
    });
    app.get('/book.xlsx', async (req, res) => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('One').addRow([1, 'a', new Date()]);
        res.type('xlsx');
        await workbook.xlsx.write(res, { zip: { compression: 'STORE' } });
        res.end();
    });
    app.get('/rows.csv', (req, res) => {
        res.header('Content-Type', 'text/csv');
        const stringifier = stringify({ header: true, columns: ['id', 'name', 'note'] });
        stringifier.pipe(res);
        for (const row of rows) stringifier.write(row);
        stringifier.end();
    });
    app.post('/import', (req, res, next) => {
        const read = [];
        const parser = parse({ columns: true, skip_empty_lines: true });
        parser.on('data', (row) => read.push(row));
        pipeline(req, parser, (err) => (err ? res.status(400).json({ code: err.code, read: read.length }) : res.json({ read: read.length, last: read.at(-1) })));
    });
    app.post('/convert', (req, res) => {
        res.type('csv');
        pipeline(req, parse({ columns: true }), stringify({ header: true, delimiter: ';' }), res, (err) => t.record('converted', err));
    });
    await t.listen(app);
    const pdf = await t.request({ path: '/invoice.pdf' });
    t.record('pdf', { starts: pdf.text.slice(0, 8), ends: pdf.text.trimEnd().slice(-5) });
    for (const path of ['/report.xlsx', '/book.xlsx']) {
        const { body } = await t.request({ path });
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(body);
        const sheet = workbook.worksheets[0];
        t.record('read back', { path, name: sheet.name, rows: sheet.rowCount, row: sheet.getRow(sheet.rowCount).values });
    }
    const { text } = await t.request({ path: '/rows.csv' });
    const csv = { 'Content-Type': 'text/csv' };
    const bytes = Buffer.from(text);
    await t.request({ method: 'POST', path: '/import', headers: csv, body: [bytes.subarray(0, 1001), { delay: 5 }, bytes.subarray(1001, 60000), { delay: 5 }, bytes.subarray(60000)] });
    await t.request({ method: 'POST', path: '/import', headers: csv, body: 'id,name\n1,a\n2,b,c\n' });
    await t.request({ method: 'POST', path: '/convert', headers: csv, body: 'id,name\n1,a\n2,"b;c"\n' });
    await t.request({ method: 'POST', path: '/convert', headers: csv, chunked: true, body: ['id,name\n1,', { delay: 10 }, 'a\n'] });
};
