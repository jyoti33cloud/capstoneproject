import writeExcelFile from 'write-excel-file/browser';
import { parseDay } from './reportFormat';

// The API sends counts and averages as text, so they are converted to numbers
// that Excel can add up and sort. Missing values become empty cells.
const isMissing = (value) => value === null || value === undefined || value === '';
const text = (value) => (isMissing(value) ? null : { value: String(value), type: String });
const number = (value, format) => (isMissing(value) ? null : { value: Number(value), type: Number, format });
const decimal = (value) => number(value, '0.00');
const percent = (value) => (isMissing(value) ? null : number(Number(value) / 100, '0.00%'));

// Excel dates have no time zone, so the calendar day is written as it is.
const date = (value, format = 'yyyy-mm-dd') => {
  if (isMissing(value)) return null;
  const day = parseDay(value);
  return { value: new Date(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate())), type: Date, format };
};
const month = (value) => date(value, 'mmm yyyy');

// Each column: heading, field, cell type, width in characters.
const CLIENT_COLUMNS = [
  ['ID', 'id', number, 8],
  ['Name', 'name', text, 25],
  ['Email', 'email', text, 30],
  ['Total Sessions', 'total_sessions', number, 16],
  ['Completed Sessions', 'completed_sessions', number, 20],
  ['First Session', 'first_session', date, 14],
  ['Last Session', 'last_session', date, 14],
  ['Therapists', 'therapists', text, 35]
];

const THERAPIST_COLUMNS = [
  ['ID', 'id', number, 8],
  ['Name', 'name', text, 25],
  ['Email', 'email', text, 30],
  ['Total Appointments', 'total_appointments', number, 20],
  ['Completed', 'completed', number, 12],
  ['Confirmed', 'confirmed', number, 12],
  ['Pending', 'pending', number, 12],
  ['Cancelled', 'cancelled', number, 12],
  ['Unique Clients', 'unique_clients', number, 16],
  ['Completion Rate', 'completion_rate', percent, 17],
  ['Average Session Hours', 'avg_session_hours', decimal, 23],
  ['Repeat Client Rate', 'repeat_client_rate', percent, 19]
];

const TREND_COLUMNS = [
  ['Month', 'month', month, 12],
  ['Total Appointments', 'total_appointments', number, 20],
  ['Completed', 'completed_appointments', number, 12],
  ['Unique Clients', 'unique_clients', number, 16],
  ['Active Therapists', 'therapists_active', number, 18]
];

const heading = (value) => ({ value, type: String, fontWeight: 'bold' });

function tableSheet(sheet, columns, rows) {
  return {
    sheet,
    data: [
      columns.map(([title]) => heading(title)),
      ...rows.map((row) => columns.map(([, field, toCell]) => toCell(row[field])))
    ],
    columns: columns.map(([, , , width]) => ({ width })),
    stickyRowsCount: 1
  };
}

function summarySheet(sheet, entries) {
  return {
    sheet,
    data: [[heading('Category'), heading('Value')], ...entries.map(([label, cell]) => [text(label), cell])],
    columns: [{ width: 28 }, { width: 14 }],
    stickyRowsCount: 1
  };
}

const download = (sheets, name) =>
  writeExcelFile(sheets, { worker: false }).toFile(`${name}-Report-${new Date().toISOString().split('T')[0]}.xlsx`);

export const exportOverview = (report) =>
  download([
    summarySheet('Overview', [
      ['Clients Served', number(report.clients_served.total_clients)],
      ['Active Clients (30d)', number(report.clients_served.active_clients_30d)],
      ['Active Clients (7d)', number(report.clients_served.active_clients_7d)],
      ['Total Sessions', number(report.therapy_sessions.total_sessions)],
      ['Completed Sessions', number(report.therapy_sessions.completed_sessions)],
      ['Completion Rate', percent(report.appointment_statistics.completion_rate)],
      ['Cancellation Rate', percent(report.appointment_statistics.cancellation_rate)],
      ['Total Events', number(report.workshop_attendance.total_events)],
      ['Total Registrations', number(report.workshop_attendance.total_registrations)],
      ['Attendance Rate', percent(report.workshop_attendance.attendance_rate)]
    ])
  ], 'Organization');

export const exportClients = (clients) => download([tableSheet('Clients', CLIENT_COLUMNS, clients)], 'Clients');

export const exportTherapists = (therapists) =>
  download([tableSheet('Therapists', THERAPIST_COLUMNS, therapists)], 'Therapists');

export const exportTrends = (trends, revenue) =>
  download([
    tableSheet('Monthly Trends', TREND_COLUMNS, trends),
    summarySheet('Revenue & Utilization', [
      ['Paid Events', number(revenue.total_paid_events)],
      ['Event Registrations', number(revenue.total_event_registrations)],
      ['Capacity Utilization', percent(revenue.capacity_utilization)]
    ])
  ], 'Trends');
