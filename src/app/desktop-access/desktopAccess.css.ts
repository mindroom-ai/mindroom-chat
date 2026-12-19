import { createVar, globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { ButtonFace } from '../ui/kit/Button.css';
import { Actions as SheetActions } from '../ui/kit/PropertyList.css';

export const ModalDialog = style({
  selectors: {
    '&&': {
      maxHeight: `min(85dvh, calc(100% - 2 * ${config.space.S400}))`,
    },
  },
});

export const ModalDialogLimits = style({
  selectors: {
    '&&': {
      maxWidth: `min(${toRem(600)}, calc(100% - 2 * ${config.space.S400}))`,
    },
  },
});

export const WrapText = style({ minInlineSize: 0, overflowWrap: 'anywhere' });

export const ApprovalTitleBar = style({
  selectors: {
    '&&': {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr) auto',
      rowGap: config.space.S100,
    },
  },
});
export const ApprovalSummary = style({ gridColumn: '1 / -1', minInlineSize: 0 });
export const ApprovalManageTitle = style({ maxBlockSize: 'min(3lh, 24dvb)', overflowY: 'auto' });
export const ApprovalCode = style({
  fontSize: toRem(16),
  fontWeight: 600,
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
});

export const PanelContent = style([
  WrapText,
  { display: 'flex', flexDirection: 'column', gap: config.space.S400, padding: config.space.S400 },
]);
export const ManageContent = style({
  selectors: { '&&': { paddingBlockStart: config.space.S100 } },
});

export const WrapAction = style([
  WrapText,
  {
    maxInlineSize: '100%',
    selectors: {
      '&&': { whiteSpace: 'normal', lineHeight: 1.25, paddingBlock: config.space.S200 },
    },
  },
]);

export const DownloadAction = style([WrapAction, { textDecoration: 'none' }]);

export const BrewCommandRow = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'center',
  columnGap: config.space.S200,
  maxInlineSize: '100%',
});
globalStyle(`${BrewCommandRow} > code`, { fontSize: toRem(12) });

export const Row = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  flexWrap: 'wrap',
  gap: config.space.S200,
  padding: config.space.S200,
});

export const Allowed = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
});

export const PermissionGroup = style({
  borderRadius: config.radii.R400,
  backgroundColor: `color-mix(in srgb, ${color.Background.Container} 56%, transparent)`,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});
globalStyle(`${PermissionGroup} > * + *`, {
  borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});

export const RowText = style([WrapText, { flex: '1 1 min(100%, 14rem)' }]);

const noticeAccent = createVar();
const notice = style([WrapText, { display: 'flex', alignItems: 'start', gap: config.space.S200 }]);
// Text inherits the dialog foreground for contrast; only the icon uses the accent.
globalStyle(`${notice} > svg`, {
  color: noticeAccent,
  flexShrink: 0,
  marginBlockStart: toRem(2),
});

export const Notice = styleVariants({
  warning: [notice, { vars: { [noticeAccent]: color.Warning.Main }, fontWeight: 600 }],
  critical: [notice, { vars: { [noticeAccent]: color.Critical.Main } }],
  success: [notice, { vars: { [noticeAccent]: color.Success.Main }, fontWeight: 600 }],
});

export const VerificationDigits = style({
  fontSize: toRem(28),
  fontWeight: 600,
  letterSpacing: '0.18em',
  fontVariantNumeric: 'tabular-nums',
  userSelect: 'all',
});

export const OptionGrid = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: config.space.S100,
  '@media': {
    '(max-width: 26rem)': { gridTemplateColumns: 'minmax(0, 1fr)' },
    '(pointer: coarse)': { gap: config.space.S200 },
  },
});

export const Choice = style({
  selectors: { '&&': { justifyContent: 'start', textAlign: 'start' } },
});

globalStyle(`${Choice} > ${ButtonFace}`, {
  '@media': { '(pointer: coarse)': { inlineSize: '100%', justifyContent: 'start' } },
});

export const Block = style({ display: 'block' });

export const PickerDetail = style([Block, WrapText, { fontFamily: 'var(--font-mono)' }]);

export const PickerRow = style({
  width: '100%',
  selectors: { '&&': { justifyContent: 'space-between', textAlign: 'start' } },
});
globalStyle(`${PickerRow} > ${ButtonFace}`, {
  '@media': { '(pointer: coarse)': { inlineSize: '100%', justifyContent: 'space-between' } },
});
globalStyle(`${Choice} > ${ButtonFace} > svg, ${PickerRow} > ${ButtonFace} > svg`, {
  flexShrink: 0,
});

export const PairedAgentActions = style([
  SheetActions,
  { alignItems: 'center', selectors: { '&&': { justifyContent: 'start' } } },
]);

export const StatusPill = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  paddingBlock: toRem(3),
  paddingInline: config.space.S200,
  borderRadius: config.radii.Pill,
  fontWeight: 600,
  whiteSpace: 'nowrap',
  flexShrink: 0,
});
export const ManageStatus = style({ selectors: { '&&': { whiteSpace: 'normal', flexShrink: 1 } } });

export const StatusPillTone = styleVariants({
  active: {
    backgroundColor: color.Success.Container,
    color: color.Success.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Success.ContainerLine}`,
  },
  waiting: {
    backgroundColor: color.Warning.Container,
    color: color.Warning.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Warning.ContainerLine}`,
  },
  neutral: {
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  },
  critical: {
    backgroundColor: color.Critical.Container,
    color: color.Critical.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Critical.ContainerLine}`,
  },
});

export const StatusDot = style({
  width: toRem(8),
  height: toRem(8),
  borderRadius: config.radii.Pill,
  flexShrink: 0,
});

export const StatusDotTone = styleVariants({
  active: { backgroundColor: color.Success.Main },
  waiting: { backgroundColor: color.Warning.Main },
  neutral: { backgroundColor: color.SurfaceVariant.OnContainer },
  critical: { backgroundColor: color.Critical.Main },
});

export const StatusBanner = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderRadius: config.radii.R400,
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  border: `${config.borderWidth.B300} solid ${color.Warning.ContainerLine}`,
});

globalStyle(`${StatusBanner} svg`, {
  flexShrink: 0,
});

export const PairedComputersList = style({ listStyle: 'none', margin: 0, padding: 0 });
export const ManageRoster = style({
  borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  paddingBlockStart: config.space.S300,
});
export const ManageComputerRow = style({ selectors: { '&&': { paddingInline: 0 } } });

export const EditComputer = style([WrapText, { flex: '1 1 100%' }]);

export const ComputerRename = style({
  selectors: { '&[aria-disabled="true"]': { opacity: 0.5, cursor: 'default' } },
});

export const LimitsSection = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S300,
  borderBlockStart: `1px solid ${color.Surface.ContainerLine}`,
  paddingBlockStart: config.space.S300,
});

export const AppList = style({ maxBlockSize: 'min(13.5rem, 55dvb)', padding: toRem(2) });

export const ChecklistRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  padding: config.space.S200,
  cursor: 'pointer',
  selectors: {
    '&[data-disabled="true"]': { cursor: 'default', opacity: 0.6 },
    '&:has(input:focus-visible)': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
  },
});

export const MonospaceText = style([WrapText, { fontFamily: 'var(--font-mono)' }]);

// Keep ordinary IDs readable in full and allow inspection even when an ID exceeds three lines.
export const ApprovalId = style([MonospaceText, { maxBlockSize: '3lh', overflowY: 'auto' }]);

export const ShellApprovalRoot = style({
  display: 'flex',
  flexDirection: 'column',
  height: '100dvh',
  overflow: 'hidden',
  padding: config.space.S300,
  boxSizing: 'border-box',
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
});

export const ShellApprovalCard = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S300,
  flex: '1 1 auto',
  minHeight: 0,
  overflow: 'hidden',
  padding: config.space.S300,
  borderRadius: config.radii.R400,
  backgroundColor: color.Surface.Container,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});

export const ShellApprovalHeader = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  flexShrink: 0,
});

export const ShellApprovalBody = style({
  flex: '1 1 auto',
  minHeight: 0,
  overflowY: 'auto',
  outlineOffset: toRem(-2),
});

export const ShellApprovalBodyContent = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
});

export const ShellApprovalFooter = style({
  display: 'flex',
  flexDirection: 'column',
  flexShrink: 0,
  borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  paddingBlockStart: config.space.S200,
});

export const ShellApprovalScrollHint = style({
  paddingBlockEnd: config.space.S200,
});

export const ShellFooterError = style({
  color: color.Critical.Main,
  marginBlockEnd: config.space.S200,
  maxHeight: toRem(72),
  overflowY: 'auto',
  overflowWrap: 'anywhere',
});

const shellToken = style({
  display: 'inline',
  paddingInline: toRem(3),
  borderRadius: config.radii.R300,
  whiteSpace: 'nowrap',
});

export const ShellEscapeToken = style([
  shellToken,
  {
    backgroundColor: color.Warning.Container,
    color: color.Warning.OnContainer,
    border: `1px solid ${color.Warning.ContainerLine}`,
    fontWeight: 600,
  },
]);

export const ShellTabToken = style([
  shellToken,
  {
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  },
]);

export const ShellNonAsciiChar = style({
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  borderBlockEnd: `1.5px dotted ${color.Warning.Main}`,
  borderRadius: toRem(2),
});

export const ShellIsolatedText = style({
  unicodeBidi: 'isolate',
  textAlign: 'start',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});

const shellLineHeight = 1.45;

export const ShellCommandBox = style([
  MonospaceText,
  ShellIsolatedText,
  {
    margin: 0,
    padding: config.space.S200,
    borderRadius: config.radii.R300,
    backgroundColor: color.Background.Container,
    border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
    fontSize: toRem(12),
    lineHeight: shellLineHeight,
    userSelect: 'text',
  },
]);

export const ShellNumberedCommandBox = style([
  ShellCommandBox,
  {
    display: 'grid',
    gridTemplateColumns: 'max-content minmax(0, 1fr)',
    columnGap: config.space.S200,
    alignItems: 'start',
  },
]);

export const ShellLineNumber = style({
  color: color.Background.OnContainer,
  opacity: 0.85,
  fontVariantNumeric: 'tabular-nums',
  textAlign: 'end',
  userSelect: 'none',
  selectors: { '&::before': { content: 'attr(data-line)' } },
});

export const ShellLineContent = style({
  minWidth: 0,
  minHeight: `${shellLineHeight}em`,
});

export const ExtensionPanelBody = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  paddingBlockStart: config.space.S100,
});

export const ExtensionGuide = style({
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderRadius: config.radii.R300,
  backgroundColor: color.SurfaceVariant.Container,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
});

export const ExtensionGuideSummary = style({
  cursor: 'pointer',
  fontWeight: 600,
  color: color.SurfaceVariant.OnContainer,
  userSelect: 'none',
  selectors: {
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: toRem(2),
      borderRadius: config.radii.R300,
    },
  },
});

export const ExtensionGuideActions = style({
  marginBlockStart: config.space.S200,
});

export const ExtensionGuideList = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  marginBlockStart: config.space.S200,
  marginBlockEnd: 0,
  paddingInlineStart: config.space.S400,
});

export const ExtensionGuideTip = style({
  marginBlockStart: config.space.S200,
  marginBlockEnd: 0,
});
