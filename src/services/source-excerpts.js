// Excerpts keep literal source text. Adjacent ranges merge so a match straddling
// the introduction or footer never acquires an artificial gap in the middle.
const OMITTED = '\n[...пропуск...]\n';
function safeSlice(text, start, end) {
  if (start && /[\uDC00-\uDFFF]/u.test(text[start])) start++;
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
  return text.slice(start, end);
}

function pageExcerpt(value, query, limit = 24000, hint = '') {
  const text = String(value || '');
  limit = Math.max(0, Math.floor(limit) || 0);
  if (text.length <= limit) return { text, truncated: false };
  if (limit < 100) return { text: safeSlice(text, 0, limit), truncated: true };

  // Budget the middle before selecting it. In particular at 850/2100 characters
  // a fixed-size block + overlap would never fit between the first and last part.
  const head = Math.min(1200, Math.floor(limit / 3));
  const tail = Math.min(1200, Math.floor(limit / 4));
  const windows = Math.min(8, Math.ceil((limit - head - tail) / 1400));
  const width = Math.floor((limit - head - tail - (windows + 1) * OMITTED.length) / windows);
  const terms = [...new Set(String(query || '').toLowerCase().match(/[\p{L}\p{N}]{3,}|[0-9]{2}/gu) || [])]
    .filter(term => term.length <= 60).slice(0, 24);
  const hits = [];
  const add = (index, score) => {
    const start = Math.max(head, Math.min(text.length - tail - width, index));
    hits.push({ start, end: start + width, score });
  };
  // An exact provider snippet can locate a useful passage even when the question
  // is phrased differently. An absent snippet is never spliced into page text.
  if (hint && hint.length <= width) {
    const at = text.indexOf(hint);
    if (at >= 0) add(at - Math.floor((width - hint.length) / 2), Infinity);
  }
  if (terms.length && (windows > 1 || !hits.length)) {
    // Each term advances monotonically. Avoid rescanning six overlapping
    // windows in full or allocating another lowercase string at every step.
    const lower = text.toLowerCase();
    const positions = terms.map(term => lower.indexOf(term));
    const step = Math.max(1, Math.floor(width / 6));
    for (let start = 0; start + width <= text.length; start += step) {
      let score = 0;
      for (let i = 0; i < terms.length; i++) {
        const term = terms[i];
        if (positions[i] >= 0 && positions[i] < start) positions[i] = lower.indexOf(term, start);
        const pos = positions[i];
        if (pos >= start && pos + term.length <= start + width) {
          score += 1 - Math.abs(pos + term.length / 2 - start - width / 2) / (2 * width);
        }
      }
      if (score) add(start, score);
    }
  }
  const chosen = [];
  for (const hit of hits.sort((a, b) => b.score - a.score)) {
    if (!chosen.some(part => part.start < hit.end && part.end > hit.start)) chosen.push(hit);
    if (chosen.length === windows) break;
  }
  const free = limit - chosen.length * width - (chosen.length + 1) * OMITTED.length - head - tail;
  const ranges = [{ start: 0, end: head + Math.ceil(free / 2) }, ...chosen,
    { start: text.length - tail - Math.floor(free / 2), end: text.length }];
  const merged = [];
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && last.end >= range.start) last.end = Math.max(last.end, range.end);
    else merged.push(range);
  }
  return { text: merged.map(part => safeSlice(text, part.start, part.end)).join(OMITTED), truncated: true };
}

// The compact writer and the main writer share the same selection logic.
// A potentially stale provider summary is unnecessary next to a complete page.
function writerExcerpt(source, query, limit) {
  const page = source.pageText || '';
  const snippet = source.snippet || '';
  const excerpt = pageExcerpt(page || snippet, query, limit, page && snippet);
  excerpt.truncated ||= Boolean(source.truncated);
  if (page && snippet && excerpt.truncated && !excerpt.text.includes(snippet)) {
    const separate = pageExcerpt(snippet, query, Math.min(420, Math.floor(limit / 4)));
    if (separate.text && !excerpt.text.includes(separate.text)) {
      excerpt.text = pageExcerpt(page, query, limit - separate.text.length, snippet).text;
      excerpt.snippet = separate.text;
    }
  }
  return excerpt;
}

module.exports = { pageExcerpt, writerExcerpt };
