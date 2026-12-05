const { sql } = require('kysely');
const { fold } = require('./text');

/**
 * Accent- and case-insensitive "contains" on a column name or raw expression: every
 * word of the term must appear, in any order. Relies on the fold_text() SQL function.
 */
function foldedMatch(column, term) {
  const words = fold(term).split(' ').filter(Boolean).slice(0, 8);
  if (!words.length) return sql`FALSE`;
  const target = typeof column === 'string' ? sql.ref(column) : column;
  const parts = words.map((word) => {
    const like = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
    return sql`fold_text(${target}) LIKE ${like}`;
  });
  return sql`(${sql.join(parts, sql` AND `)})`;
}

module.exports = { foldedMatch };
