// Serialized into the CSP-hashed script. Keep all browser dependencies inside.
export function initDashboard() {
  const byId = id => document.getElementById(id);
  const table = byId('events-table');
  const body = table.tBodies[0];
  const headers = [...table.tHead.rows[0].cells];
  const names = headers.map(th => th.querySelector('.sort').textContent);
  const rows = [...body.rows].map(row => ({
    row, values: [...row.cells].map(cell => cell.textContent)
  }));
  const filters = new Map();
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'accent' });
  let sortIndex = -1;
  let ascending = true;
  let visible;
  const pagers = [...document.querySelectorAll('.pagination')];
  let pageSize = Number(pagers[0].querySelector('select').value);
  let page = 1;

  function targetPage(action, total) {
    if (action === 'first') return 1;
    if (action === 'last') return total;
    return Math.min(total, Math.max(1, page + Number(action)));
  }

  function renderPage() {
    const total = Math.max(1, Math.ceil(visible.length / pageSize));
    const start = (page - 1) * pageSize;
    const items = visible.slice(start, start + pageSize);
    body.replaceChildren(...items.map(item => item.row));
    table.parentElement.scrollTop = 0;
    byId('count').textContent = items.length
      ? `Showing ${start + 1}–${start + items.length} of ${visible.length}`
      : 'Showing 0 results';
    byId('preview').hidden = true;
    for (const pager of pagers) {
      pager.querySelector('select').value = String(pageSize);
      pager.querySelector('.page-number').textContent = `Page ${page} of ${total}`;
      for (const button of pager.querySelectorAll('button'))
        button.disabled = targetPage(button.dataset.page, total) === page;
    }
  }

  for (const pager of pagers) {
    pager.querySelector('select').onchange = ({ target }) => {
      pageSize = Number(target.value);
      page = 1;
      renderPage();
    };
    pager.onclick = ({ target }) => {
      if (!target.matches('button[data-page]')) return;
      page = targetPage(target.dataset.page, Math.max(1, Math.ceil(visible.length / pageSize)));
      renderPage();
    };
  }

  const period = byId('period').elements;
  function constrainEnd() {
    period.to.min = period.date.value;
    if (period.to.value < period.date.value) period.to.value = period.date.value;
  }
  period.date.addEventListener('change', constrainEnd);
  constrainEnd();

  function key(type, value) {
    if (type === 'integer') return BigInt(value);
    if (type === 'number') return Number(value);
    return value.toLowerCase();
  }

  function matches(value, { type, op, low, high }) {
    if (op === 'empty') return value === '';
    if (op === 'filled') return value !== '';
    if (op === 'in') return low.has(value);
    if (!value) return false;
    // PostgreSQL emits fixed-width UTC timestamps. Filter by day, sort at full precision.
    const v = key(type, type === 'timestamp' ? value.slice(0, 10) : value);
    switch (op) {
      case 'contains': return v.includes(low);
      case 'excludes': return !v.includes(low);
      case 'prefix': return v.startsWith(low);
      case 'suffix': return v.endsWith(low);
      case 'eq': return v === low;
      case 'ne': return v !== low;
      case 'gt': return v > low;
      case 'lt': return v < low;
      case 'ge': return v >= low;
      case 'le': return v <= low;
      case 'between': return v >= low && v <= high;
    }
  }

  function render() {
    visible = rows.filter(({ values }) => {
      for (const [i, filter] of filters)
        if (!matches(values[i], filter)) return false;
      return true;
    });
    headers.forEach((th, i) => {
      th.setAttribute('aria-sort', i !== sortIndex ? 'none' : ascending ? 'ascending' : 'descending');
      const button = th.querySelector('.filter');
      button.classList.toggle('active', filters.has(i));
      button.title = filters.get(i)?.label ?? 'Filter ' + names[i];
    });
    if (sortIndex >= 0) {
      const type = headers[sortIndex].dataset.type;
      visible.sort((a, b) => {
        const x = a.values[sortIndex], y = b.values[sortIndex];
        if (!x || !y) return Number(!x) - Number(!y);
        const left = key(type, x), right = key(type, y);
        const order = ['text', 'json'].includes(type)
          ? collator.compare(left, right) : left < right ? -1 : left > right ? 1 : 0;
        return ascending ? order : -order;
      });
    }
    page = 1;
    renderPage();
    byId('empty').hidden = visible.length > 0;
    byId('reset').disabled = !filters.size && sortIndex < 0;
  }

  const dialog = document.querySelector('dialog');
  const operator = byId('operator');
  const first = byId('first');
  const last = byId('last');
  const choices = byId('choices');
  let index, type;

  function updateInputs() {
    const op = operator.value;
    choices.hidden = op !== 'in';
    if (!choices.hidden && !choices.childElementCount) {
      const current = filters.get(index);
      const values = [...new Set(rows.map(item => item.values[index]))].sort(collator.compare);
      for (const value of values) {
        const label = document.createElement('label');
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.value = value;
        check.checked = current?.op === 'in' && current.low.has(value);
        label.append(check, value || '(blank)');
        choices.append(label);
      }
    }
    first.hidden = ['empty', 'filled', 'in'].includes(op);
    last.hidden = op !== 'between';
    for (const input of [first, last]) {
      input.disabled = input.hidden;
      input.required = !input.hidden;
      input.setCustomValidity('');
    }
  }

  function openFilter(i) {
    index = i;
    type = headers[i].dataset.type;
    const current = filters.get(i);
    const date = type === 'timestamp';
    const numeric = type === 'number' || type === 'integer';
    byId('filter-title').textContent = names[i] + (date ? ' (UTC)' : '');
    const conditions = date || numeric
      ? { eq: date ? 'On' : 'Equals', ne: 'Not equal', gt: date ? 'After' : 'Greater than',
          lt: date ? 'Before' : 'Less than', ge: 'At least', le: 'At most', between: 'Between (inclusive)' }
      : { contains: 'Contains', excludes: 'Does not contain', eq: 'Equals', ne: 'Does not equal',
          prefix: 'Starts with', suffix: 'Ends with' };
    if (type === 'text') conditions.in = 'Select values';
    conditions.empty = 'Is blank';
    conditions.filled = 'Is not blank';
    operator.replaceChildren(...Object.entries(conditions).map(([op, label]) => new Option(label, op)));
    if (current) operator.value = current.op;
    choices.replaceChildren();
    for (const input of [first, last]) {
      input.type = date ? 'date' : type === 'number' ? 'number' : 'text';
      input.pattern = type === 'integer' ? '-?[0-9]+' : '.*';
      input.step = 'any';
      input.value = (input === first ? current?.first : current?.last) ?? '';
    }
    updateInputs();
    dialog.showModal();
    (first.hidden ? operator : first).focus();
  }

  operator.onchange = updateInputs;
  byId('criteria').oninput = () => last.setCustomValidity('');
  byId('criteria').onsubmit = event => {
    event.preventDefault();
    const op = operator.value;
    const low = op === 'in' ? new Set([...choices.querySelectorAll(':checked')].map(c => c.value))
      : first.hidden ? null : key(type, first.value);
    const high = last.hidden ? null : key(type, last.value);
    if (op === 'between' && high < low) {
      last.setCustomValidity('Upper bound must be at least the lower bound.');
      last.reportValidity();
      return;
    }
    const label = operator.selectedOptions[0].text + ' ' +
      (op === 'in' ? [...low].join(', ') : [low, high].filter(v => v !== null).join(' – '));
    filters.set(index, { type, op, low, high, first: first.value, last: last.value, label });
    dialog.close();
    render();
  };
  byId('clear').onclick = () => {
    filters.delete(index);
    dialog.close();
    render();
  };
  byId('cancel').onclick = () => dialog.close();
  headers.forEach((th, i) => {
    th.querySelector('.sort').onclick = () => {
      ascending = i !== sortIndex || !ascending;
      sortIndex = i;
      render();
    };
    th.querySelector('.filter').onclick = () => openFilter(i);
  });
  byId('reset').onclick = () => {
    filters.clear();
    sortIndex = -1;
    render();
  };

  const json = [...body.querySelectorAll('.json')];
  const preview = byId('preview');
  const toggle = byId('toggle');
  function expanded(button) {
    return button.getAttribute('aria-expanded') === 'true';
  }
  function updateToggle() {
    toggle.textContent = json.some(expanded) ? 'Collapse all' : 'Expand all';
    preview.hidden = true;
  }
  toggle.disabled = !json.length;
  toggle.onclick = () => {
    const expand = !json.some(expanded);
    for (const button of json) button.setAttribute('aria-expanded', expand);
    updateToggle();
  };
  body.onclick = ({ target }) => {
    if (!target.matches('.json')) return;
    target.setAttribute('aria-expanded', !expanded(target));
    updateToggle();
  };
  function showPreview({ target }) {
    if (!target.matches('.json') || expanded(target)) return;
    preview.textContent = target.textContent;
    preview.hidden = false;
    const rect = target.getBoundingClientRect();
    preview.style.left = Math.max(8, Math.min(rect.left, innerWidth - preview.offsetWidth - 8)) + 'px';
    preview.style.top = (rect.bottom + preview.offsetHeight < innerHeight
      ? rect.bottom : Math.max(8, rect.top - preview.offsetHeight)) + 'px';
  }
  body.onmouseover = showPreview;
  body.addEventListener('focusin', showPreview);
  body.addEventListener('focusout', () => { preview.hidden = true; });
  body.onmouseout = event => {
    if (event.relatedTarget !== preview) preview.hidden = true;
  };
  preview.onmouseleave = () => { preview.hidden = true; };
  document.addEventListener('keydown', e => { if (e.key === 'Escape') preview.hidden = true; });
  table.parentElement.onscroll = () => { preview.hidden = true; };

  byId('export-csv').onclick = () => {
    const csv = [names, ...visible.map(item => item.values)].map(values =>
      values.map(value => '"' + value.replace(/"/g, '""') + '"').join(',')
    ).join('\r\n');
    const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'analytics-' + table.dataset.date + '.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  const deletion = byId('delete-events');
  deletion.onsubmit = () => window.confirm('Delete all events where ' + deletion.elements.column.value +
    ' = ' + JSON.stringify(deletion.elements.value.value) + ' across all dates?');
  render();
}
