export const PANEL_ROUTE = 'api/company-os';
export const PANEL_FILE_ROUTE = PANEL_ROUTE + '-file';
export const PANEL_UPLOAD_ROUTE = PANEL_ROUTE + '-upload';
export const PANEL_PDF_ROUTE = PANEL_ROUTE + '-pdf';
export const PANEL_ASR_ROUTE = PANEL_ROUTE + '-asr';
export const PANEL_REMOTE_UPLOAD_ROUTE = PANEL_ROUTE + '-remote-upload';
export const REMOTE_INPUT_LIMIT = 8 * 1024 * 1024;
export const PANEL_ATTACHMENT_ROUTE = PANEL_ROUTE + '-attachment';

/** Running on the computer is allowed for two hours after a person signs in or verifies; use never extends it. */
export const REMOTE_EXECUTION_WINDOW_SECONDS = 2 * 60 * 60;
export const WEB_REQUEST_HEADER = 'x-harness-web-request';
export const MAC_OFFLINE = '本机离线，无法访问。';
export const MAC_REVERIFY = '让 Mac 执行前请验证身份';

export const DEVICE_REVOKED = '这台 Mac 已被吊销，请重新配对';
