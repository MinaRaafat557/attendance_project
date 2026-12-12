import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { academicRecords, saveAcademicRecord } from '../../lib/apiClient';
import Button from '../../components/ui/Button';
import Card, { CardBody } from '../../components/ui/Card';
import { useAuth } from '../../hooks/useAuth';

const names = {
  departments: 'Departments', academic_terms: 'Academic terms', subjects: 'Subjects', subject_offerings: 'Offerings',
  groups: 'Groups', students: 'Students', professors: 'Professors', teaching_assistants: 'Teaching assistants',
  enrollments: 'Enrollments', teaching_assignments: 'Teaching assignments', rooms: 'Rooms',
  audit_logs: 'Activity log', migration_issues: 'Migration review',
};
const arabic = {
  departments: 'الأقسام', academic_terms: 'الفصول الدراسية', subjects: 'المواد', subject_offerings: 'المواد المطروحة',
  groups: 'المجموعات', students: 'الطلاب', professors: 'أعضاء هيئة التدريس', teaching_assistants: 'المعيدون',
  enrollments: 'التسجيل', teaching_assignments: 'تكليفات التدريس', rooms: 'القاعات',
  audit_logs: 'سجل النشاط', migration_issues: 'مراجعة الترحيل',
};
const levels = ['1', '2', '3', '4'];
const instructorStatus = ['active', 'inactive'];
const roomTypes = ['Classroom', 'Lab', 'Lecture Hall'];
const relation = (target, required = true) => ({ target, required });
const select = (options, required = true) => ({ options, required });
const number = (min, max, initial = min) => ({ type: 'number', min, max, initial, required: true });
const optional = { required: false };
const profileFields = { name_en: 'text', name_ar: 'text', email: 'email', national_id: 'text' };
const contactFields = { department_id: relation('departments', false), phone: optional };
const catalog = {
  departments: { code: 'text', name: 'text' },
  academic_terms: { academic_year: { placeholder: '2026-2027', required: true }, semester: select(['first', 'second']),
    starts_on: 'date', ends_on: 'date' },
  subjects: { code: 'text', name_en: 'text', name_ar: 'text', department_id: relation('departments'), level: select(levels),
    credit_hours: number(1, 4, 3), subject_type: select(['both', 'lecture', 'section']), description: optional },
  subject_offerings: { subject_id: relation('subjects'), term_id: relation('academic_terms') },
  groups: { offering_id: relation('subject_offerings'), group_name: 'text', section_number: number(1, 100),
    max_capacity: number(1, 500, 30) },
  students: { ...profileFields, ...contactFields, student_id_number: 'text', faculty: 'text', major: 'text',
    level: select(levels), enrollment_status: select(['Active', 'Inactive', 'Graduated', 'Suspended']),
    rfid_card_id: optional, rfid_status: select(['inactive', 'active', 'lost']) },
  professors: { ...profileFields, ...contactFields, department_id: relation('departments'), employee_id: optional,
    academic_rank: select(['Professor', 'Associate Professor', 'Assistant Professor', 'Lecturer'], false),
    office_location: optional, status: select(instructorStatus) },
  teaching_assistants: { name: 'text', name_ar: optional, email: 'email', ...contactFields, employee_id: optional, status: select(instructorStatus) },
  enrollments: { student_id: relation('students'), offering_id: relation('subject_offerings'), group_id: relation('groups', false) },
  teaching_assignments: { offering_id: relation('subject_offerings'), group_id: relation('groups', false),
    professor_id: relation('professors', false), ta_id: relation('teaching_assistants', false) },
  rooms: { room_code: 'text', building: 'text', capacity: number(1, 1000, 30), room_type: select(roomTypes),
    equipment: { required: false, list: true } },
};

const profileResources = new Set(['students', 'professors', 'teaching_assistants']);
const archivable = new Set(['departments', 'academic_terms', 'subjects', 'subject_offerings', 'groups', 'enrollments', 'teaching_assignments', 'rooms']);
const fixed = { subject_offerings: ['subject_id', 'term_id'], groups: ['offering_id'], enrollments: ['student_id', 'offering_id'],
  teaching_assignments: ['offering_id'] };
const inputClass = 'mt-1 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface-1)] p-2';
const labelFor = (key) => ({ ta_id: 'Teaching assistant', rfid_card_id: 'RFID card UID', rfid_status: 'RFID status',
  name_en: 'English name', name_ar: 'Arabic name', starts_on: 'Start date', ends_on: 'End date',
  subject_type: 'Class type', section_number: 'Section number' })[key] ||
  key.replace(/_id$/, '').replaceAll('_', ' ').replace(/^./, (ch) => ch.toUpperCase());
const arabicFields = { code: 'الرمز', name: 'الاسم', name_en: 'الاسم بالإنجليزية', name_ar: 'الاسم بالعربية',
  department_id: 'القسم', level: 'المستوى', credit_hours: 'الساعات المعتمدة', subject_type: 'نوع الحصة',
  description: 'الوصف', subject_id: 'المادة', term_id: 'الفصل الدراسي', offering_id: 'المادة المطروحة',
  group_id: 'المجموعة', group_name: 'اسم المجموعة', section_number: 'رقم المجموعة', max_capacity: 'السعة',
  student_id: 'الطالب', professor_id: 'الدكتور', ta_id: 'المعيد', academic_year: 'العام الدراسي', semester: 'الفصل الدراسي',
  starts_on: 'تاريخ البداية', ends_on: 'تاريخ النهاية', student_id_number: 'الرقم الجامعي', email: 'البريد الإلكتروني',
  national_id: 'الرقم القومي', phone: 'الهاتف', faculty: 'الكلية', major: 'التخصص', enrollment_status: 'حالة القيد',
  rfid_card_id: 'رقم بطاقة RFID', rfid_status: 'حالة البطاقة', employee_id: 'رقم الموظف', status: 'الحالة',
  building: 'المبنى', room_code: 'رمز القاعة', capacity: 'السعة', equipment: 'التجهيزات', room_type: 'نوع القاعة',
  academic_rank: 'الدرجة العلمية', office_location: 'المكتب' };

export async function allOptions(resource) {
  const rows = [];
  for (let page = 1; ; page++) {
    const data = await academicRecords(resource, { page, perPage: 100 });
    rows.push(...data.items);
    if (!data.has_more) return rows;
  }
}

function title(resource, row, options) {
  if (resource === 'academic_terms') return [row.academic_year, row.semester].join(' · ');
  const nameOf = (type, id) => {
    const item = options[type]?.find((candidate) => candidate.id === id);
    return item ? title(type, item, options) : id;
  };
  if (resource === 'subject_offerings') return nameOf('subjects', row.subject_id) + ' · ' + nameOf('academic_terms', row.term_id);
  if (resource === 'enrollments') return nameOf('students', row.student_id) + ' · ' + nameOf('subject_offerings', row.offering_id);
  if (resource === 'teaching_assignments') {
    const person = row.professor_id ? nameOf('professors', row.professor_id) : nameOf('teaching_assistants', row.ta_id);
    return person + ' · ' + nameOf('subject_offerings', row.offering_id);
  }
  if (resource === 'subjects') return [row.code, row.name_en || row.name_ar].filter(Boolean).join(' · ');
  if (resource === 'groups') {
    return [row.group_name, options.subject_offerings && row.offering_id && nameOf('subject_offerings', row.offering_id)].filter(Boolean).join(' · ');
  }
  return row.name_en || row.name || row.room_code || row.issue || row.action || row.id;
}

export function AcademicEditor({ resource, record, initial = {}, offerTermId, options, onDone, onCancel }) {
  const { lang } = useAuth();
  const isArabic = lang === 'ar';
  const specs = catalog[resource];
  const [values, setValues] = useState(() => Object.fromEntries(Object.entries(specs).map(([field, definition]) => {
    const spec = typeof definition === 'string' ? {} : definition;
    const value = record?.[field] ?? initial[field] ?? spec.initial ?? (spec.required ? spec.options?.[0] : '') ?? '';
    return [field, spec.list && Array.isArray(value) ? value.join(', ') : value];
  })));
  const [archived, setArchived] = useState(Boolean(record?.archived));
  const [manageAccount, setManageAccount] = useState(false);
  const [account, setAccount] = useState({ email: record?.account?.email || '', password: '', enabled: record?.account?.enabled ?? true });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [lookupSearch, setLookupSearch] = useState({});

  function change(field, value) {
    setValues((prev) => ({ ...prev, [field]: value, ...(field === 'offering_id' && specs.group_id ? { group_id: '' } : {}) }));
  }

  async function submit(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const body = Object.fromEntries(Object.entries(values).map(([field, value]) => {
        const spec = specs[field];
        if (spec.type === 'number') value = Number(value);
        if (spec.list) value = value.split(',').map((item) => item.trim()).filter(Boolean);
        return [field, value];
      }));
      if (archivable.has(resource)) body.archived = archived;
      if (offerTermId) body.offer_term_id = offerTermId;
      if (manageAccount) {
        body.account = { enabled: account.enabled };
        if (account.email) body.account.email = account.email;
        if (account.password) body.account.password = account.password;
      }
      const updated = await saveAcademicRecord(resource, record?.id, body);
      onDone(updated);
    } catch (issue) {
      setError(issue.message || 'The record could not be saved.');
    } finally {
      setSaving(false);
    }
  }

  return <form className="space-y-4" onSubmit={submit}>
    <h2 className="text-lg font-semibold">{isArabic
      ? (record ? 'تعديل · ' : 'إضافة · ') + arabic[resource]
      : (record ? 'Edit ' : 'Add ') + names[resource].toLowerCase()}</h2>
    <div className="grid gap-3 md:grid-cols-2">
      {Object.entries(specs).map(([name, definition]) => {
        const spec = typeof definition === 'string' ? { type: definition, required: true } : definition;
        const disabled = Boolean(record && fixed[resource]?.includes(name));
        let choices = spec.target ? options[spec.target] || [] : [];
        choices = choices.filter((item) => (!item.archived || item.id === values[name]) &&
          (name !== 'group_id' || values.offering_id === item.offering_id));
        const label = isArabic ? arabicFields[name] || labelFor(name) : labelFor(name);
        const search = (lookupSearch[name] || '').trim().toLowerCase();
        const optionsToShow = choices.filter((item) => !search || item.id === values[name] ||
          title(spec.target, item, options).toLowerCase().includes(search));
        return <div key={name}>
          {choices.length > 15 && !disabled && <input className={inputClass} aria-label={label + ' search'}
            placeholder={isArabic ? 'بحث' : 'Search options'} value={lookupSearch[name] || ''}
            onChange={(event) => setLookupSearch({ ...lookupSearch, [name]: event.target.value })} />}
          <label><span>{label}</span>
          {spec.target || spec.options ? <select className={inputClass} required={spec.required} value={values[name]}
            disabled={disabled} onChange={(event) => change(name, event.target.value)}>
            <option value="">{spec.required ? 'Select' : 'None'}</option>
            {spec.options?.map((value) => <option key={value} value={value}>{value}</option>)}
            {optionsToShow.map((item) => <option key={item.id} value={item.id}>{title(spec.target, item, options)}</option>)}
          </select> : <input className={inputClass} type={spec.type || 'text'} placeholder={spec.placeholder}
            min={spec.min} max={spec.max} required={spec.required} value={values[name]}
            onChange={(event) => change(name, event.target.value)} />}
          </label>
        </div>;
      })}
    </div>
    {archivable.has(resource) && record && <label className="flex items-center gap-2">
      <input type="checkbox" checked={archived} onChange={(event) => setArchived(event.target.checked)} /> Archived
    </label>}
    {profileResources.has(resource) && <fieldset className="space-y-3">
      <legend>{record?.account ? `Portal login · ${record.account.enabled ? 'Enabled' : 'Disabled'}` : 'Portal login'}</legend>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={manageAccount} onChange={(event) => setManageAccount(event.target.checked)} />
        {record?.account ? 'Manage portal account' : 'Create portal account'}
      </label>
      {manageAccount && <div className="grid gap-3 md:grid-cols-2">
        <label>Login email<input className={inputClass} type="email" placeholder={values.email} value={account.email}
          onChange={(event) => setAccount({ ...account, email: event.target.value })} /></label>
        <label>{record?.account ? 'New password (optional)' : 'Initial password'}<input className={inputClass}
          type="password" autoComplete="new-password" minLength={12} maxLength={72} required={!record?.account}
          value={account.password} onChange={(event) => setAccount({ ...account, password: event.target.value })} /></label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={account.enabled} onChange={(event) => setAccount({ ...account, enabled: event.target.checked })} />
          Enable login
        </label>
      </div>}
    </fieldset>}
    {error && <p role="alert">{error}</p>}
    <div className="flex gap-2">
      <Button type="submit" loading={saving}>{isArabic ? 'حفظ' : 'Save'}</Button>
      <Button variant="secondary" disabled={saving} onClick={onCancel}>{isArabic ? 'إلغاء' : 'Cancel'}</Button>
    </div>
  </form>;
}

export default function Academic() {
  const { lang } = useAuth();
  const [params, setParams] = useSearchParams();
  const requested = params.get('view');
  const resource = Object.hasOwn(names, requested) ? requested : 'subjects';
  const labels = lang === 'ar' ? arabic : names;
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [editor, setEditor] = useState(null);
  const [data, setData] = useState(null);
  const [options, setOptions] = useState({});
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const canEdit = Boolean(catalog[resource]);
  const searchable = ['subjects', 'students', 'professors', 'teaching_assistants', 'rooms', 'departments'].includes(resource);

  useEffect(() => {
    let active = true;
    const relations = new Set(Object.values(catalog[resource] || {}).flatMap((spec) => spec.target ? [spec.target] : []));
    if (['groups', 'enrollments', 'teaching_assignments', 'subject_offerings'].includes(resource)) {
      relations.add('subjects');
      relations.add('academic_terms');
      relations.add('subject_offerings');
    }
    const timer = setTimeout(async () => {
      try {
        const [result, refs] = await Promise.all([
          academicRecords(resource, { page, search: query }),
          Promise.all(Array.from(relations, async (type) => [type, await allOptions(type)])),
        ]);
        if (active) {
          setData(result);
          setOptions(Object.fromEntries(refs));
        }
      } catch (issue) {
        if (active) setError(issue.message);
      }
    }, query ? 250 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [resource, page, query, reload]);

  function selectResource(value) {
    setData(null);
    setError('');
    setEditor(null);
    setPage(1);
    setQuery('');
    setParams({ view: value });
  }

  return <div className="space-y-4">
    <h1 className="text-2xl font-semibold">{lang === 'ar' ? 'الإدارة الأكاديمية' : 'Academic administration'}</h1>
    <label className="block max-w-sm">{lang === 'ar' ? 'القسم' : 'Manage'}
      <select className={inputClass} value={resource} onChange={(event) => selectResource(event.target.value)}>
        {Object.keys(names).map((name) => <option key={name} value={name}>{labels[name]}</option>)}
      </select>
    </label>
    {editor && <Card><CardBody><AcademicEditor key={editor.id || 'new'} resource={resource} record={editor.id ? editor : null}
      options={options} onCancel={() => setEditor(null)} onDone={() => {
        setEditor(null); setData(null); setReload((value) => value + 1);
      }} /></CardBody></Card>}
    <Card><CardBody className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h2 className="text-lg font-semibold">{labels[resource]}</h2>
        {searchable && <label>Search<input className={inputClass} value={query} onChange={(event) => {
          setData(null); setError(''); setPage(1); setQuery(event.target.value);
        }} /></label>}
        {canEdit && <Button disabled={!data || Boolean(editor)} onClick={() => setEditor({})}>Add record</Button>}
      </div>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">Loading…</p>}
      {data && <ul className="divide-y divide-[var(--color-border)]">
        {!data.items.length && <li className="py-3">No records found.</li>}
        {data.items.map((row) => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div>
            <p className="font-medium">{title(resource, row, options)}{row.archived && ' · Archived'}</p>
            <p className="text-sm text-[var(--color-text-secondary)]">
              {[row.group_id && title('groups', options.groups?.find((item) => item.id === row.group_id) || { id: row.group_id }, options),
                row.email, row.student_id_number, row.resource, row.record_id, row.actor, row.occurred_at].filter(Boolean).join(' · ')}
            </p>
          </div>
          {canEdit && <Button size="sm" variant="secondary" disabled={Boolean(editor)} onClick={() => setEditor(row)}>Edit</Button>}
        </li>)}
      </ul>}
      <div className="flex items-center gap-3">
        <Button size="sm" variant="secondary" disabled={page === 1 || Boolean(editor)} onClick={() => {
          setData(null); setPage((value) => value - 1);
        }}>Previous</Button>
        <span>Page {page}</span>
        <Button size="sm" variant="secondary" disabled={!data?.has_more || Boolean(editor)} onClick={() => {
          setData(null); setPage((value) => value + 1);
        }}>Next</Button>
      </div>
    </CardBody></Card>
  </div>;
}
