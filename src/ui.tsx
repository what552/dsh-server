import React from 'react';

type IconProps = { size?: number };

function Glyph({ size = 16, children, width = 1.6 }: IconProps & { children: React.ReactNode; width?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
    strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">{children}</svg>;
}

export const FolderIcon = ({ size = 18 }: IconProps) => <Glyph size={size} width={1.7}>
  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></Glyph>;
export const FileIcon = (props: IconProps) => <Glyph {...props}>
  <path d="M6 3h8l4 4v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" /><path d="M14 3v4h4" /></Glyph>;
export const TextFileIcon = (props: IconProps) => <Glyph {...props}>
  <path d="M6 3h8l4 4v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" /><path d="M14 3v4h4M8 12h8M8 16h5" /></Glyph>;
export const ImageIcon = (props: IconProps) => <Glyph {...props}>
  <rect x="3.5" y="4.5" width="17" height="15" rx="2" /><circle cx="9" cy="10" r="1.6" /><path d="m20.5 16-4.5-4.5L6 19.5" /></Glyph>;
export const SearchIcon = (props: IconProps) => <Glyph {...props}><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></Glyph>;
export const UploadIcon = (props: IconProps) => <Glyph {...props}><path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" /></Glyph>;
export const DownloadIcon = (props: IconProps) => <Glyph {...props}><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" /></Glyph>;
export const NewFolderIcon = (props: IconProps) => <Glyph {...props}>
  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><path d="M12 10.5v5M9.5 13h5" /></Glyph>;
export const ListIcon = (props: IconProps) => <Glyph {...props}><path d="M8 6.5h12M8 12h12M8 17.5h12M4 6.5h.01M4 12h.01M4 17.5h.01" /></Glyph>;
export const GridIcon = (props: IconProps) => <Glyph {...props}>
  <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
  <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" /></Glyph>;
export const RefreshIcon = (props: IconProps) => <Glyph {...props}><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4" /></Glyph>;
export const SettingsIcon = (props: IconProps) => <Glyph {...props}>
  <path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" /></Glyph>;
export const ExternalIcon = (props: IconProps) => <Glyph {...props}><path d="M14 5h5v5M19 5l-8 8M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4" /></Glyph>;
export const CloseIcon = (props: IconProps) => <Glyph {...props}><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" /></Glyph>;
export const ResizeIcon = ({ inward, ...props }: IconProps & { inward: boolean }) => <Glyph {...props}>
  <path d={inward ? 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5' : 'M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5'} /></Glyph>;
export const PencilIcon = (props: IconProps) => <Glyph {...props}><path d="M14.5 5.5l4 4L9 19H5v-4z" /></Glyph>;
export const ChevronIcon = (props: IconProps) => <Glyph {...props}><path d="m9 6 6 6-6 6" /></Glyph>;
export const LaptopIcon = (props: IconProps) => <Glyph {...props}>
  <rect x="4.5" y="5" width="15" height="10" rx="1.5" /><path d="M2.5 18.5h19" /></Glyph>;
export const CloudIcon = (props: IconProps) => <Glyph {...props}>
  <path d="M7 18.5a4.5 4.5 0 0 1-.6-8.96 5.75 5.75 0 0 1 11.1 1.06A3.95 3.95 0 0 1 17 18.5z" /></Glyph>;
export const ChatIcon = (props: IconProps) => <Glyph {...props}>
  <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8l-5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" /></Glyph>;

export const errorText = (error: unknown) => error instanceof Error ? error.message : '请求没有完成，请重试。';

/**
 * Shared look for every plugin surface: the host's own text colour and background carry the theme
 * (light or dark), neutrals are mixed from that colour, and one clay accent marks the main action.
 */
export const baseStyles = `
.company-os-panel { --cos-accent:#c96442; --cos-accent-hover:#b4553a; --cos-on-accent:#fff;
  --cos-line:color-mix(in srgb,currentColor 12%,transparent); --cos-line-strong:color-mix(in srgb,currentColor 20%,transparent);
  --cos-wash:color-mix(in srgb,currentColor 4%,transparent); --cos-hover:color-mix(in srgb,currentColor 7%,transparent);
  --cos-muted:color-mix(in srgb,currentColor 62%,transparent); --cos-good:#3d8a5a; --cos-warn:#b7791f; --cos-bad:#c2410c;
  --cos-serif:"Copernicus","Tiempos Headline",ui-serif,Georgia,"Songti SC","Noto Serif SC",serif;
  height:100%; overflow:auto; box-sizing:border-box; font-size:14px; line-height:1.5;
  padding:28px max(28px, var(--dsh-frame-leading-clearance, 28px)) 40px; }
.company-os-panel *, .cos-dialog * { box-sizing:border-box; }
.cos-page-width { max-width:960px; margin:0 auto; }
.cos-title-row { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; margin-bottom:22px; }
.cos-title-row h1 { font-family:var(--cos-serif); font-weight:500; font-size:26px; line-height:1.2; letter-spacing:-.01em; margin:0; }
.cos-subtitle { margin:4px 0 0; color:var(--cos-muted); font-size:13px; display:flex; flex-wrap:wrap; align-items:center; gap:4px 12px; }
.cos-dot { display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:6px; vertical-align:1px; background:var(--cos-muted); }
.cos-dot[data-tone="good"] { background:var(--cos-good); } .cos-dot[data-tone="warn"] { background:var(--cos-warn); }
.cos-dot[data-tone="bad"] { background:var(--cos-bad); }
.company-os-panel h2 { font-size:15px; font-weight:600; margin:0; }
.cos-muted { color:var(--cos-muted); font-size:13px; }
.cos-icon-row { display:flex; gap:2px; flex-shrink:0; }
.company-os-panel :where(button, .cos-button), .cos-dialog :where(button, .cos-button) {
  font:inherit; color:inherit; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; gap:6px;
  height:34px; padding:0 13px; border-radius:9px; border:1px solid var(--cos-line-strong); background:transparent;
  text-decoration:none; white-space:nowrap; transition:background-color .12s, border-color .12s; }
.company-os-panel :where(button:hover:not(:disabled), .cos-button:hover), .cos-dialog :where(button:hover:not(:disabled), .cos-button:hover) { background:var(--cos-hover); }
.company-os-panel :where(button:disabled), .cos-dialog :where(button:disabled) { opacity:.45; cursor:default; }
.company-os-panel :is(button,a,input,textarea,summary):focus-visible, .cos-dialog :is(button,a,input,textarea):focus-visible {
  outline:2px solid var(--cos-accent); outline-offset:2px; }
.company-os-panel .cos-primary, .cos-dialog .cos-primary { background:var(--cos-accent); border-color:transparent; color:var(--cos-on-accent); font-weight:500; }
.company-os-panel .cos-primary:hover:not(:disabled), .cos-dialog .cos-primary:hover:not(:disabled) { background:var(--cos-accent-hover); }
.company-os-panel .cos-ghost, .cos-dialog .cos-ghost { border-color:transparent; }
.company-os-panel .cos-icon, .cos-dialog .cos-icon { width:34px; padding:0; border-color:transparent; color:var(--cos-muted); }
.company-os-panel .cos-icon:hover:not(:disabled), .cos-dialog .cos-icon:hover:not(:disabled) { color:inherit; }
.company-os-panel :where(input:not([type=checkbox]):not([type=file]), textarea), .cos-dialog :where(textarea, input) {
  font:inherit; color:inherit; width:100%; min-width:0; background:transparent; border:1px solid var(--cos-line-strong);
  border-radius:10px; padding:8px 11px; transition:border-color .12s, box-shadow .12s; }
.company-os-panel :where(input:not([type=checkbox]):not([type=file]), textarea):focus, .cos-dialog :where(textarea, input):focus {
  outline:none; border-color:var(--cos-accent); box-shadow:0 0 0 3px color-mix(in srgb,var(--cos-accent) 18%,transparent); }
.cos-banner { margin:0 0 14px; padding:9px 13px; border-radius:10px; font-size:13px; background:var(--cos-wash); border:1px solid var(--cos-line); }
.cos-banner[role=alert] { color:var(--cos-bad); background:color-mix(in srgb,var(--cos-bad) 7%,transparent); border-color:color-mix(in srgb,var(--cos-bad) 22%,transparent); }
.cos-empty { text-align:center; padding:48px 16px; color:var(--cos-muted); }
.cos-empty svg { width:28px; height:28px; margin-bottom:8px; opacity:.7; }
.cos-empty p { margin:0; }
.cos-dialog { width:min(460px,calc(100vw - 32px)); border:1px solid color-mix(in srgb,currentColor 14%,transparent); border-radius:16px; padding:0;
  color:light-dark(#1f1e1d,#f5f4ef); background:light-dark(#ffffff,#30302e); box-shadow:0 18px 48px rgb(0 0 0 / .18); font-size:14px; line-height:1.5;
  --cos-accent:#c96442; --cos-accent-hover:#b4553a; --cos-on-accent:#fff; --cos-line:color-mix(in srgb,currentColor 12%,transparent);
  --cos-line-strong:color-mix(in srgb,currentColor 20%,transparent); --cos-hover:color-mix(in srgb,currentColor 7%,transparent);
  --cos-wash:color-mix(in srgb,currentColor 4%,transparent); --cos-muted:color-mix(in srgb,currentColor 62%,transparent); --cos-bad:#c2410c; --cos-good:#3d8a5a;
  --cos-serif:"Copernicus","Tiempos Headline",ui-serif,Georgia,"Songti SC","Noto Serif SC",serif; }
.cos-dialog[open] { animation:cos-rise .16s ease-out; }
.cos-dialog::backdrop { background:color-mix(in srgb,#000 38%,transparent); }
.cos-dialog-head { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; padding:18px 18px 0 22px; }
.cos-dialog-head h2 { font-family:var(--cos-serif); font-weight:500; font-size:19px; line-height:1.3; margin:5px 0 0; overflow-wrap:anywhere; }
.cos-dialog-body { padding:12px 22px 22px; }
.cos-dialog-body p { margin:0 0 10px; }
.cos-dialog-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; margin-top:16px; }
@keyframes cos-rise { from { opacity:0; transform:translateY(6px) scale(.985); } }
@media (prefers-reduced-motion: reduce) { .cos-dialog[open] { animation:none; } .company-os-panel * { transition:none !important; } }
@media (max-width:640px) {
  .company-os-panel { padding:18px max(14px, var(--dsh-frame-leading-clearance, 14px)) 32px; }
  .cos-title-row h1 { font-size:22px; }
}
`;
