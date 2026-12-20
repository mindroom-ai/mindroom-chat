import { type Ref, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { FocusTrap } from 'focus-trap-react';
import { Box, Icon, Icons, Text, Tooltip, toRem, type IconSrc, type RectCords } from 'folds';
import { stopPropagation } from '../lib/keyboard';
import { PopOut, TooltipProvider } from '../ui/directional';
import { Line, Menu, MenuItem, IconButton } from '../ui/glass/GlassPrimitives';
import type { CallDeviceKind, CallDevices } from './RoomCall';
import * as css from './CallPanel.css';

type ControlProps = {
  label: string;
  /** Its state, such as who paused, in its tooltip instead of its name and to screen readers. */
  description?: string;
  icon: IconSrc;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  /** Silenced audio (a muted microphone, sound off) is tinted red so nobody talks unheard. */
  off?: boolean;
  critical?: boolean;
  /** Something everyone in the call should know of, such as the transcript paused. */
  warning?: boolean;
  pressed?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  /** Like TitleButton, keep focus and the explanation while the control is held. */
  held?: boolean;
  /** Smaller, flat button for a panel's header. */
  small?: boolean;
};

/** A round call control (or flat header icon when `small`) that names itself in a tooltip. */
export function CallControl({
  label,
  description,
  icon,
  onClick,
  off,
  critical,
  warning,
  pressed,
  expanded,
  disabled,
  held,
  small,
}: ControlProps) {
  let variant: 'Critical' | 'Warning' | 'Surface' | 'SurfaceVariant' = small
    ? 'Surface'
    : 'SurfaceVariant';
  if (critical || off) variant = 'Critical';
  else if (warning) variant = 'Warning';
  return (
    <TooltipProvider
      position="Top"
      offset={4}
      tooltip={
        <Tooltip>
          <Text size="T200">{description ?? label}</Text>
        </Tooltip>
      }
    >
      {(anchorRef) => (
        <IconButton
          ref={anchorRef}
          size={small ? '300' : '500'}
          radii={small ? '300' : 'Pill'}
          variant={variant}
          fill={critical || (small && !off && !warning) ? 'None' : 'Soft'}
          className={critical ? css.EndControl : held ? css.HeldControl : undefined}
          aria-label={label}
          aria-description={description}
          aria-pressed={pressed}
          aria-expanded={expanded}
          aria-haspopup={expanded === undefined ? undefined : 'menu'}
          disabled={disabled}
          aria-disabled={held || undefined}
          onClick={held ? undefined : onClick}
        >
          <Icon size={small ? '200' : '400'} src={icon} />
        </IconButton>
      )}
    </TooltipProvider>
  );
}

type DeviceList = Record<CallDeviceKind, MediaDeviceInfo[]>;
const NO_DEVICES: DeviceList = { audioinput: [], videoinput: [], audiooutput: [] };

/** The browser's microphones, cameras and speakers; names appear once a device was allowed. */
export const useMediaDevices = (enabled: boolean): DeviceList => {
  const [devices, setDevices] = useState<DeviceList>(NO_DEVICES);
  useEffect(() => {
    const media = navigator.mediaDevices;
    if (!enabled || !media?.enumerateDevices) return undefined;
    let active = true;
    const read = () => {
      media
        .enumerateDevices()
        .then((list) => {
          if (!active) return;
          setDevices({
            audioinput: list.filter((device) => device.kind === 'audioinput'),
            videoinput: list.filter((device) => device.kind === 'videoinput'),
            audiooutput: list.filter((device) => device.kind === 'audiooutput'),
          });
        })
        .catch(() => undefined);
    };
    read();
    media.addEventListener?.('devicechange', read);
    return () => {
      active = false;
      media.removeEventListener?.('devicechange', read);
    };
  }, [enabled]);
  return devices;
};

const DEVICE_KINDS: CallDeviceKind[] = ['audioinput', 'videoinput', 'audiooutput'];
const DEVICE_LABEL_KEYS = {
  audioinput: 'featureUi.calls.devices.microphone',
  videoinput: 'featureUi.calls.devices.camera',
  audiooutput: 'featureUi.calls.devices.speaker',
} as const;

type DeviceSelectionProps = {
  cameraDisabled?: boolean;
  chosen: CallDevices;
  onChoose: (kind: CallDeviceKind, deviceId: string) => void;
};

type DeviceMenuProps = DeviceSelectionProps & {
  requestClose: () => void;
  ref?: Ref<HTMLDivElement>;
};

/**
 * Picks the microphone, camera and speaker; a browser that cannot route audio has no speakers.
 * The ref reaches the menu, which the focus trap around it needs.
 */
function DeviceMenu({ cameraDisabled, chosen, onChoose, requestClose, ref }: DeviceMenuProps) {
  const { t } = useTranslation();
  const devices = useMediaDevices(true);
  const kinds = DEVICE_KINDS.filter((kind) => devices[kind].length > 0);
  return (
    // Focusable itself, so the focus trap has a place while the browser still lists the devices.
    <Menu
      ref={ref}
      role="menu"
      tabIndex={-1}
      className={css.DeviceMenu}
      aria-label={t('featureUi.calls.devices.title')}
    >
      <div style={{ minHeight: 0, overflowY: 'auto' }}>
        {kinds.map((kind, kindIndex) => {
          // A facing-only choice cannot be matched to an enumerated camera.
          const facing = kind === 'videoinput' ? chosen.cameraFacingMode : undefined;
          const selected =
            facing === 'user' || facing === 'environment'
              ? chosen[kind] || undefined
              : (chosen[kind] ?? devices[kind][0]?.deviceId);
          return (
            <Box
              key={kind}
              direction="Column"
              role="group"
              aria-labelledby={`call-devices-${kind}`}
            >
              {kindIndex > 0 && <Line size="300" />}
              <Text
                id={`call-devices-${kind}`}
                className={css.DeviceGroupLabel}
                size="L400"
                priority="300"
              >
                {t(DEVICE_LABEL_KEYS[kind])}
              </Text>
              <Box direction="Column" gap="100" style={{ padding: '0 4px 4px' }}>
                {devices[kind].map((device, index) => {
                  const checked = device.deviceId === selected;
                  const name =
                    device.label ||
                    (device.deviceId === 'default'
                      ? t('featureUi.calls.devices.systemDefault')
                      : t('featureUi.calls.devices.unnamed', {
                          kind: t(DEVICE_LABEL_KEYS[kind]),
                          number: index + 1,
                        }));
                  return (
                    <MenuItem
                      key={device.deviceId || `${kind}-${index}`}
                      size="300"
                      radii="300"
                      role="menuitemradio"
                      aria-checked={checked}
                      disabled={kind === 'videoinput' && cameraDisabled}
                      variant={checked ? 'Primary' : 'Surface'}
                      fill={checked ? 'Soft' : 'None'}
                      after={checked ? <Icon size="100" src={Icons.Check} /> : undefined}
                      onClick={() => {
                        onChoose(kind, device.deviceId);
                        requestClose();
                      }}
                    >
                      <Text as="span" size="T300" align="Left" truncate style={{ flexGrow: 1 }}>
                        {name}
                      </Text>
                    </MenuItem>
                  );
                })}
              </Box>
            </Box>
          );
        })}
      </div>
    </Menu>
  );
}

/** The settings control: opens the device menu above itself. */
export function DeviceControl(selection: DeviceSelectionProps) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<RectCords>();
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAnchor(undefined), []);
  return (
    <>
      <CallControl
        label={t('featureUi.call.callControls.settings')}
        icon={Icons.Setting}
        expanded={!!anchor}
        onClick={(event) => {
          const { x, y, width, height } = event.currentTarget.getBoundingClientRect();
          setAnchor((current) => (current ? undefined : { x, y, width, height }));
        }}
      />
      <PopOut
        anchor={anchor}
        position="Top"
        align="Center"
        offset={8}
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              fallbackFocus: () => menuRef.current ?? document.body,
              returnFocusOnDeactivate: true,
              clickOutsideDeactivates: () => {
                close();
                return true;
              },
              escapeDeactivates: (event) => {
                if (!stopPropagation(event)) return false;
                close();
                return true;
              },
            }}
          >
            <DeviceMenu ref={menuRef} {...selection} requestClose={close} />
          </FocusTrap>
        }
      />
    </>
  );
}

/** The screen-share menu shown when both whole-screen and in-app sharing are available. */
export function ScreenShareControl({
  label,
  entireScreenLabel,
  appShareLabel,
  onShareEntireScreen,
  onShareApp,
}: {
  label: string;
  entireScreenLabel: string;
  appShareLabel: string;
  onShareEntireScreen: () => void;
  onShareApp: () => void;
}) {
  const [anchor, setAnchor] = useState<RectCords>();
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAnchor(undefined), []);
  return (
    <>
      <CallControl
        label={label}
        icon={Icons.ScreenShare}
        expanded={!!anchor}
        onClick={(event) => {
          const { x, y, width, height } = event.currentTarget.getBoundingClientRect();
          setAnchor((current) => (current ? undefined : { x, y, width, height }));
        }}
      />
      <PopOut
        anchor={anchor}
        position="Top"
        align="Center"
        offset={8}
        data-owns-focus=""
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              fallbackFocus: () => menuRef.current ?? document.body,
              returnFocusOnDeactivate: true,
              clickOutsideDeactivates: () => {
                close();
                return true;
              },
              escapeDeactivates: (event) => {
                if (!stopPropagation(event)) return false;
                close();
                return true;
              },
            }}
          >
            <Menu
              ref={menuRef}
              role="menu"
              tabIndex={-1}
              aria-label={label}
              style={{ minWidth: toRem(196) }}
            >
              <Box direction="Column" gap="100" style={{ padding: toRem(4) }}>
                <MenuItem
                  size="300"
                  radii="300"
                  role="menuitem"
                  variant="Surface"
                  fill="None"
                  onClick={() => {
                    close();
                    onShareEntireScreen();
                  }}
                >
                  <Text as="span" size="T300" align="Left" style={{ flexGrow: 1 }}>
                    {entireScreenLabel}
                  </Text>
                </MenuItem>
                <MenuItem
                  size="300"
                  radii="300"
                  role="menuitem"
                  variant="Surface"
                  fill="None"
                  onClick={() => {
                    close();
                    onShareApp();
                  }}
                >
                  <Text as="span" size="T300" align="Left" style={{ flexGrow: 1 }}>
                    {appShareLabel}
                  </Text>
                </MenuItem>
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}
