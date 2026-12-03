// Превращает записи из Store в конкретные события на конкретные дни:
// раскрывает повторы, переводит время в немецкое, добавляет уроки и подписки.

const TYPES = {
  period: { label: 'Период',      color: '#4a8dff' },
  test:   { label: 'Контрольная', color: '#ff4d4f' },
  task:   { label: 'Задача',      color: '#3ecf8e' },
  hw:     { label: 'ДЗ',          color: '#f5c518' },
  school: { label: 'Школа',       color: '#8b95a7' },
  tutor:  { label: 'Репетитор',   color: '#a78bfa' },
  other:  { label: 'Другое',      color: '#f472b6' },
  sub:    { label: 'Подписка',    color: '#b5835a' },
};

// Порядок записей в дне: сначала по типу, выполненные задачи и ДЗ — в самый низ
const TYPE_ORDER = { period: 0, test: 1, task: 2, hw: 3, school: 4, tutor: 5, other: 6, sub: 7 };

const PERIOD_KINDS = ['каникулы', 'отпуск', 'поездка', 'другое'];

// Расписание звонков колледжа (время немецкое)
const BELLS = {
  1: ['08:00', '08:45'], 2: ['08:45', '09:30'],
  3: ['09:50', '10:35'], 4: ['10:35', '11:20'],
  5: ['11:40', '12:25'], 6: ['12:25', '13:10'],
  7: ['13:30', '14:15'], 8: ['14:15', '15:00'],
  9: ['15:20', '16:05'], 10: ['16:05', '16:50'],
};

function teacherNames(ids) {
  return (ids || []).map(id => Store.name('teachers', id)).filter(Boolean).join(', ');
}

// Время записи, у которой есть пояс ввода: возвращает время по Германии и подпись во втором поясе
function dualTime(ymdInput, hm, tzKey) {
  const de = convertTime(ymdInput, hm, tzKey, 'DE');
  const ua = convertTime(ymdInput, hm, tzKey, 'UA');
  return { ymd: de.ymd, de: de.hm, ua: ua.hm, inputTz: tzKey };
}

function noSchoolOn(ymd) {
  return Store.all('entries').some(e => e.type === 'period' && e.noSchool && e.start <= ymd && ymd <= e.end);
}

/* ---- Уроки с сайта колледжа ---- */

function schoolWeekFor(ymd) {
  return Store.all('schoolWeeks').find(w => w.monday <= ymd && ymd < addDays(w.monday, 7));
}

// Клетки расписания одного времени объединяем в «слот» с вариантами.
// Одинаковый предмет и кабинет с разными учителями — это один урок с двумя учителями, а не группы.
function buildSlots(lessons) {
  const map = new Map();
  for (const l of lessons) {
    const key = `${l.day}|${l.periods.join(',')}`;
    if (!map.has(key)) map.set(key, { key, day: l.day, periods: l.periods, entries: [] });
    map.get(key).entries.push(...l.entries);
  }
  for (const s of map.values()) {
    const byLesson = new Map();
    for (const e of s.entries) {
      const k = `${e.subject}|${e.room}`;
      if (!byLesson.has(k)) byLesson.set(k, { subject: e.subject, room: e.room, teachers: [] });
      if (e.teacher && !byLesson.get(k).teachers.includes(e.teacher)) byLesson.get(k).teachers.push(e.teacher);
    }
    for (const e of s.entries) {
      const o = byLesson.get(`${e.subject}|${e.room}`);
      o.n = (o.n || 0) + 1;
      if (e.cancelled) o.nCancelled = (o.nCancelled || 0) + 1;
      if (e.changed) o.changed = true;
    }
    s.options = [...byLesson.values()].map(o => ({ ...o, cancelled: o.nCancelled === o.n, label: `${o.subject} ${o.teachers.join('/')} ${o.room}`.replace(/\s+/g, ' ').trim() }));
    s.sig = s.options.map(o => o.label).sort().join(' | ');
    s.pickKey = `${s.key}|${s.sig}`;
  }
  return [...map.values()];
}

// Уроки слота из ключа вида «день|1,2»
function slotParts(key) {
  const [day, per] = String(key || '').split('|');
  return { day: +day, periods: (per || '').split(',').map(Number).filter(Boolean) };
}

// Какой вариант выбран: сначала точное совпадение, потом выбор в тот же день на пересекающихся уроках
// (на другой неделе сдвоенные уроки могут быть склеены иначе: 7 и 8 по отдельности или 7–8 вместе)
function resolvePick(slot) {
  if (slot.options.length === 1) return slot.options[0];
  const picks = Store.all('groupPicks');
  const exact = picks.find(p => p.key === slot.pickKey);
  const byTime = picks
    .filter(p => p !== exact)
    .filter(p => {
      if (p.slot === slot.key) return true;
      const q = slotParts(p.slot);
      return q.day === slot.day && q.periods.some(x => slot.periods.includes(x));
    })
    .sort((a, b) => ((b.slot === slot.key) - (a.slot === slot.key)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
  const same = exact ? [exact, ...byTime] : byTime;
  for (const p of same) {
    if (p.choice === '-') { if (exact === p || p.slot === slot.key) return '-'; continue; }
    // Учитель мог смениться (замена): тогда узнаём свой урок по предмету и кабинету, потом просто по предмету
    const opt = slot.options.find(o => o.label === p.choice)
      || slot.options.find(o => o.subject === p.subject && o.room === p.room)
      || slot.options.find(o => o.subject === p.subject);
    if (opt) return opt;
    // Своего урока нет среди вариантов (сайт показывает максимум 4 группы): берём введённый вручную
    if (p.choice === 'custom' && (exact === p || p.slot === slot.key)) return customOption(p);
  }
  return null;
}

// Урок, введённый вручную или взятый из обычного расписания
function customOption(p) {
  const teachers = (p.teachers || []).filter(Boolean);
  return { subject: p.subject || 'Урок', teachers, room: p.room || '', custom: true,
    label: `${p.subject || ''} ${teachers.join('/')} ${p.room || ''}`.replace(/\s+/g, ' ').trim() };
}

// Какой урок у меня обычно в это время: сначала по ручному расписанию, иначе самый частый выбор
// в тот же день недели на пересекающихся уроках в другие недели (замены учителя не в счёт)
function usualLesson(slot, exceptMonday) {
  const m = Store.all('school').find(x => x.weekday === slot.day && slot.periods.includes(x.lesson));
  if (m && Store.name('subjects', m.subjectId)) {
    return { subject: Store.name('subjects', m.subjectId), teachers: (m.teacherIds || []).map(id => Store.name('teachers', id)).filter(Boolean), room: m.room || '' };
  }
  const subj = new Map(), full = new Map();
  for (const w of Store.all('schoolWeeks')) {
    if (w.monday === exceptMonday) continue;
    for (const sl of buildSlots(w.lessons || [])) {
      if (sl.day !== slot.day || !sl.periods.some(x => slot.periods.includes(x)) || sl.periods.length > 4) continue;
      const p = resolvePick(sl);
      if (!p || p === '-' || !p.subject) continue;
      subj.set(p.subject, (subj.get(p.subject) || 0) + 1);
      if (p.changed || p.custom) continue; // учитель на замене — не мой обычный
      const c = full.get(p.label) || { opt: p, n: 0 };
      c.n++; full.set(p.label, c);
    }
  }
  const best = [...subj.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!best) return null;
  const opt = [...full.values()].filter(c => c.opt.subject === best[0]).sort((a, b) => b.n - a.n)[0];
  return opt ? { subject: opt.opt.subject, teachers: opt.opt.teachers || [], room: opt.opt.room || '' }
    : { subject: best[0], teachers: [], room: '' };
}

// Выбранный вариант; если отменены все варианты, показываем отмену, а не просьбу выбрать группу
function effectivePick(slot) {
  const pick = resolvePick(slot);
  if (pick) return pick;
  return slot.options.length && slot.options.every(o => o.cancelled) ? slot.options[0] : null;
}

function slotTime(slot) {
  const p0 = slot.periods[0], p1 = slot.periods[slot.periods.length - 1];
  return { start: (BELLS[p0] || ['00:00'])[0], end: (BELLS[p1] || BELLS[p0] || ['00:00', '00:00'])[1], label: p0 === p1 ? `${p0}` : `${p0}–${p1}` };
}

// Сколько уроков у меня обычно в этот день недели: номер последнего урока по другим неделям
// (самый частый), иначе по ручному расписанию. Нужно, чтобы «нет урока» на весь день с сайта
// (бывает с 1 по последний возможный урок) занимало только мои обычные уроки 1..N.
function usualLastPeriod(wd, exceptMonday) {
  const counts = {};
  for (const w of Store.all('schoolWeeks')) {
    if (w.monday === exceptMonday) continue;
    const ymd = addDays(w.monday, wd - 1);
    if (noSchoolOn(ymd)) continue;
    const real = buildSlots(w.lessons || []).filter(sl => {
      if (sl.day !== wd || sl.periods.length > 4) return false; // длинные блоки на весь день не в счёт
      const p = effectivePick(sl);
      return p && p !== '-';
    });
    if (!real.length) continue;
    const last = Math.max(...real.flatMap(sl => sl.periods));
    counts[last] = (counts[last] || 0) + 1;
  }
  const best = Object.entries(counts).sort((a, b) => (b[1] - a[1]) || (b[0] - a[0]))[0];
  if (best) return +best[0];
  const manual = Store.all('school').filter(x => x.weekday === wd && BELLS[x.lesson]).map(x => x.lesson);
  return manual.length ? Math.max(...manual) : null;
}

// Уроки, которые показывать у блока «нет урока»: не дальше моего обычного последнего урока
function noLessonPeriods(slot, week) {
  const n = usualLastPeriod(slot.day, week.monday);
  if (!n || slot.periods[0] > n) return slot.periods;
  return slot.periods.filter(p => p <= n);
}

// Когда неделя школы закончилась: конец последнего урока в пятницу (или в последний учебный день недели).
// После этого в расписании показываем уже следующую неделю.
function schoolWeekEnd(week) {
  for (let d = 6; d >= 1; d--) {
    const ymd = addDays(week.monday, d - 1);
    const ls = noSchoolOn(ymd) ? [] : autoLessons(week, ymd, false);
    if (ls.length) return { ymd, hm: ls.map(l => l.end).sort().pop() };
  }
  return { ymd: addDays(week.monday, 4), hm: '00:00' };
}

function schoolWeekOver(week) {
  const now = instantIn(TZ.DE, new Date());
  const end = schoolWeekEnd(week);
  return now.ymd > end.ymd || (now.ymd === end.ymd && now.hm >= end.hm);
}

function autoLessons(week, ymd, withCancelled) {
  const wd = weekday(ymd);
  const out = [];
  for (const slot of buildSlots(week.lessons).filter(s => s.day === wd)) {
    const t = slotTime(slot);
    const pick = effectivePick(slot);
    if (pick === '-') continue;
    if (pick && pick.cancelled) {
      // Отменённый урок моей группы не считается уроком дня
      if (withCancelled) out.push({ key: `school:${week.id}:${slot.key}`, type: 'school', entry: { auto: true, slot, ymd }, ymd, start: t.start, end: t.end, periods: slot.periods, cancelled: true, title: `${t.label}. ${pick.subject}` });
      continue;
    }
    const base = { key: `school:${week.id}:${slot.key}`, type: 'school', entry: { auto: true, slot, ymd }, ymd, start: t.start, end: t.end, periods: slot.periods };
    if (pick) {
      out.push({ ...base, title: `${t.label}. ${pick.subject}`, sub: [pick.changed ? 'замена' : '', pick.teachers.join(', '), pick.room].filter(Boolean).join(' · ') });
    } else {
      out.push({ ...base, title: `${t.label}. Выбери свою группу`, sub: slot.options.map(o => `${o.subject} ${o.teachers.join('/')}`).join(' / '), needsPick: true });
    }
  }
  return out;
}

function schoolLessons(ymd, withCancelled) {
  if (noSchoolOn(ymd)) return [];
  const week = schoolWeekFor(ymd);
  if (week) return autoLessons(week, ymd, withCancelled);
  const wd = weekday(ymd);
  return Store.all('school')
    .filter(s => s.weekday === wd && BELLS[s.lesson])
    .sort((a, b) => a.lesson - b.lesson)
    .map(s => ({
      key: `school:${s.id}:${ymd}`, type: 'school', entry: s, ymd, periods: [s.lesson],
      start: BELLS[s.lesson][0], end: BELLS[s.lesson][1],
      title: `${s.lesson}. ${Store.name('subjects', s.subjectId) || 'Урок'}`,
      sub: [teacherNames(s.teacherIds), s.room].filter(Boolean).join(' · '),
    }));
}

// Все уроки дня одним пунктом: «Школа» с временем от первого до последнего урока
function schoolItem(ymd) {
  const all = schoolLessons(ymd, true);
  const lessons = all.filter(l => !l.cancelled);
  const cancelled = all.filter(l => l.cancelled);
  if (!lessons.length && !cancelled.length) return null;
  if (!lessons.length) {
    return { key: `school:${ymd}`, type: 'school', ymd, lessons, allDay: true, title: 'Школа', sub: 'все уроки отменены', cancelledList: cancelled.map(l => l.title) };
  }
  return {
    key: `school:${ymd}`, type: 'school', ymd, lessons,
    start: lessons[0].start, end: lessons[lessons.length - 1].end,
    title: 'Школа',
    sub: lessons.map(l => l.title).join(', '),
    needsPick: lessons.some(l => l.needsPick),
    cancelledList: cancelled.map(l => l.title),
  };
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return hmToMin(aStart) < hmToMin(bEnd) && hmToMin(bStart) < hmToMin(aEnd);
}

// Уроки, с которыми пересекается интервал (время по Германии)
function schoolConflicts(ymd, start, end) {
  return schoolLessons(ymd).filter(l => overlaps(start, end, l.start, l.end));
}

// Даты повторов занятия (в поясе ввода), которые могут попасть на день ymd по Германии
function tutorDatesNear(e, ymd) {
  const out = [];
  for (const d of [addDays(ymd, -1), ymd, addDays(ymd, 1)]) {
    const k = diffDays(e.date, d);
    if (k < 0) continue;
    if (e.repeat === 'weekly') { if (k % 7 !== 0) continue; }
    else if (k !== 0) continue;
    if (e.until && d > e.until) continue;
    if ((e.skip || []).includes(d)) continue;
    out.push(d);
  }
  return out;
}

function tutorItem(e, occ) {
  const t = dualTime(occ, e.time, e.tz);
  const endDe = minToHm(hmToMin(t.de) + (+e.duration || 60));
  const name = Store.name('tutors', e.tutorId) || 'Занятие';
  const alt = e.tz === 'UA' ? `${e.time} по Украине` : `${t.ua} по Украине`;
  const item = {
    key: `tutor:${e.id}:${occ}`, type: 'tutor', entry: e, occ, ymd: t.ymd,
    start: t.de, end: endDe, title: name, sub: e.note || '', alt,
  };
  item.conflicts = schoolConflicts(t.ymd, item.start, item.end);
  return item;
}

function taskOnDay(e, ymd) {
  if (!e.date) return false;
  const k = diffDays(e.date, ymd);
  if (k < 0) return false;
  if (e.until && ymd > e.until) return false;
  if (e.repeat === 'daily') return true;
  if (e.repeat === 'everyN') return k % Math.max(1, +e.n || 1) === 0;
  return k === 0;
}

function itemsForDay(ymd) {
  const today = todayYmd();
  const items = [];

  for (const e of Store.all('entries')) {
    switch (e.type) {
      case 'hw':
        if (e.date === ymd) {
          items.push({
            key: `hw:${e.id}`, type: 'hw', entry: e, ymd, allDay: true,
            title: Store.name('subjects', e.subjectId) || 'ДЗ',
            sub: [e.text, teacherNames(e.teacherIds)].filter(Boolean).join(' · '),
            done: !!e.done, overdue: !e.done && e.date < today, checkable: true,
          });
        }
        break;

      case 'test':
        if (e.date === ymd) {
          items.push({
            key: `test:${e.id}`, type: 'test', entry: e, ymd, allDay: true,
            title: Store.name('subjects', e.subjectId) || 'Контрольная',
            sub: [e.topic, teacherNames(e.teacherIds)].filter(Boolean).join(' · '),
          });
        }
        break;

      case 'tutor':
        for (const occ of tutorDatesNear(e, ymd)) {
          const it = tutorItem(e, occ);
          if (it.ymd === ymd) items.push(it);
        }
        break;

      case 'task': {
        let show = false, done = false;
        if (!e.date) {
          // Бессрочная: висит на сегодняшнем дне, пока не отмечена; отмеченная остаётся на дне отметки
          if (!e.done) show = ymd === today;
          else { show = e.doneDate === ymd; done = true; }
        } else if (taskOnDay(e, ymd)) {
          show = true;
          done = e.repeat && e.repeat !== 'none' ? (e.doneDates || []).includes(ymd) : !!e.done;
        }
        if (show) {
          const rep = e.repeat === 'daily' ? 'каждый день' : e.repeat === 'everyN' ? `каждые ${e.n} дн.` : (!e.date ? 'без срока' : '');
          items.push({
            key: `task:${e.id}:${ymd}`, type: 'task', entry: e, ymd, occ: ymd, allDay: true,
            title: e.text, sub: rep, done, checkable: true,
            overdue: !done && !!e.date && (!e.repeat || e.repeat === 'none') && ymd < today,
          });
        }
        break;
      }

      case 'period':
        if (e.start <= ymd && ymd <= e.end) {
          items.push({
            key: `period:${e.id}`, type: 'period', entry: e, ymd, allDay: true, period: true,
            title: e.title || e.kind, sub: `${e.kind} · ${fmtShort(e.start)} – ${fmtShort(e.end)}`,
            isStart: ymd === e.start, isEnd: ymd === e.end,
          });
        }
        break;

      case 'other': {
        if (e.time) {
          for (const d of [addDays(ymd, -1), ymd, addDays(ymd, 1)]) {
            if (d !== e.date) continue;
            const t = dualTime(d, e.time, e.tz || 'DE');
            if (t.ymd !== ymd) continue;
            const end = e.endTime ? convertTime(d, e.endTime, e.tz || 'DE', 'DE').hm : null;
            items.push({
              key: `other:${e.id}`, type: 'other', entry: e, ymd, start: t.de, end,
              title: e.title || 'Событие', sub: otherSub(e),
              alt: (e.tz || 'DE') === 'UA' ? `${e.time} по Украине` : `${t.ua} по Украине`,
            });
          }
        } else if (e.date === ymd) {
          items.push({ key: `other:${e.id}`, type: 'other', entry: e, ymd, allDay: true, title: e.title || 'Событие', sub: otherSub(e) });
        }
        break;
      }
    }
  }

  // Подписки: каждый месяц в день списания (если в месяце меньше дней — в последний день)
  const [y, m, d] = ymd.split('-').map(Number);
  for (const s of Store.all('subs')) {
    const day = Math.min(+s.day || 1, daysInMonth(y, m));
    if (day === d) {
      items.push({ key: `sub:${s.id}:${ymd}`, type: 'sub', entry: s, ymd, allDay: true, title: s.name, sub: s.price ? `${s.price} · списание` : 'списание' });
    }
  }

  const school = schoolItem(ymd);
  if (school) items.push(school);

  const rank = it => (it.done ? 100 : 0) + (TYPE_ORDER[it.type] ?? 50);
  items.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r) return r;
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
    if (!a.allDay) return hmToMin(a.start) - hmToMin(b.start);
    return 0;
  });
  return items;
}

function otherSub(e) {
  const parts = [];
  if (e.place) parts.push(`📍 ${e.place}`);
  if (e.bring) parts.push(`взять: ${e.bring}`);
  if (e.todo) parts.push(`до: ${e.todo}`);
  return parts.join(' · ');
}

// Отметка «сделано» для ДЗ и задач
function toggleDone(item) {
  const e = item.entry;
  if (e.type === 'task' && e.date && e.repeat && e.repeat !== 'none') {
    const set = new Set(e.doneDates || []);
    set.has(item.occ) ? set.delete(item.occ) : set.add(item.occ);
    e.doneDates = [...set];
  } else {
    e.done = !e.done;
    if (e.type === 'task' && !e.date) e.doneDate = e.done ? todayYmd() : null;
  }
  Store.upsert('entries', e);
}

// Все просроченные несделанные ДЗ
function overdueHomework() {
  const today = todayYmd();
  return Store.all('entries').filter(e => e.type === 'hw' && !e.done && e.date < today)
    .sort((a, b) => a.date.localeCompare(b.date));
}
