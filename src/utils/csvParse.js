const { fold } = require('./text');

/**
 * Parses CSV text into rows of trimmed cells. The delimiter (`;`, `,` or tab) is
 * taken from the header line, because French spreadsheets export with `;`.
 */
function parseTable(text) {
  const source = String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const headerLine = source.split('\n').find((l) => l.trim().length > 0) || '';
  const count = (ch) => headerLine.split(ch).length - 1;
  const delimiter = [';', '\t', ','].sort((a, b) => count(b) - count(a))[0];

  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.length > 0));
}

/** Column index of the first header matching one of the accepted names, or -1. */
function column(headers, names) {
  const keys = headers.map((h) => fold(h).replace(/[^a-z0-9]+/g, ' ').trim());
  return keys.findIndex((k) => names.includes(k));
}

/** "1500", "1 500,50", "1,500.00" or "1500 DA" -> number with 2 decimals; null when unreadable. */
function parseAmount(value) {
  let s = String(value ?? '').replace(/[\s  ]/g, '').replace(/(da|dzd)$/i, '');
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  else if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '');
  s = s.replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100) / 100;
}

module.exports = { parseTable, column, parseAmount };
