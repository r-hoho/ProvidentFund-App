// ==========================================
// GLOBAL CONSTANTS
// ==========================================

const SPREADSHEET_ID = SpreadsheetApp.getActiveSpreadsheet().getId();

// Admin emails allowed to bypass maintenance mode
const ADMIN_EMAILS = [
  'navananyeamsiri@airasia.com',
  'taa_pd_department@airasia.com'
];
const SHEET_USERS = 'Users';
const SHEET_ENROLLMENTS = 'Enrollments';
const SHEET_AUDIT = 'Audit_Log';
const SHEET_REPORTING = 'Monthly_Reporting';
const SHEET_BENEFICIARIES = 'Beneficiaries';
const SHEET_FEEDBACK = 'App_Feedback';

// Beneficiary relationship display labels (Thai primary, English in brackets).
// The stored rel value stays the English key (used as the <select> option value);
// only display is mapped. Mirror of REL_LABELS in html/JS_Utils.html — keep in sync.
const REL_LABELS = {
  'Parent':   'บิดา/มารดา (Parent)',
  'Spouse':   'คู่สมรส (Spouse)',
  'Child':    'บุตร (Child)',
  'Sibling':  'พี่น้อง (Sibling)',
  'Relative': 'ญาติ (Relative)',
  'Friend':   'เพื่อน (Friend)',
  'Other':    'อื่นๆ (Other)'
};

// ==========================================
// MONTHLY PF REPORT CONFIGURATION
// ==========================================

const PF_REPORT_FOLDER_ID = '1g8LagTQIz3Lpz2tTxA4K72ymmtO4FaRX';
const PF_REPORT_RECIPIENTS = [
  'navananyeamsiri@airasia.com'
];
const SHEET_REPORT_CONFIG = 'Report_Config';
const PF_REPORT_PROVFUND_ID = 'TAA01';
const PF_REPORT_TIMEZONE = 'Asia/Bangkok';
const PF_WEB_APP_LAUNCH_DATE = '2026-08-01';