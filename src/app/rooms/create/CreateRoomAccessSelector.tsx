import { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Box, Icon, IconSrc, Icons, Text } from 'folds';
import { IconCircle, IconCircleDot } from '@tabler/icons-react';
import { isComposingKey } from '../../lib/keyboard';
import { Button as kitButton } from '../../ui/kit/Button.css';
import { CreateRoomAccess } from '../../matrix/createRoomTypes';
import * as css from './CreateRoomAccessSelector.css';

type AccessOption = {
  access: CreateRoomAccess;
  icon: IconSrc;
  label: ReactNode;
  hint: ReactNode;
};

type CreateRoomAccessSelectorProps = {
  value: CreateRoomAccess;
  onSelect: (access: CreateRoomAccess) => void;
  /** Offer "space members" access; only rooms created inside a space can have it. */
  canRestrict?: boolean;
  disabled?: boolean;
};

/** Who may join a new room: invited people, members of the parent space, or anyone. */
export function CreateRoomAccessSelector(props: CreateRoomAccessSelectorProps) {
  const { value, onSelect, canRestrict = false, disabled = false } = props;
  const { t } = useTranslation();

  const options: AccessOption[] = [
    {
      access: CreateRoomAccess.Private,
      icon: Icons.HashLock,
      label: t('sharedUi.createRoomAccessSelector.private'),
      hint: t('sharedUi.createRoomAccessSelector.onlyPeopleWithInviteCanJoin'),
    },
    ...(canRestrict
      ? [
          {
            access: CreateRoomAccess.Restricted,
            icon: Icons.Space,
            label: t('sharedUi.createRoomAccessSelector.restricted'),
            hint: t('sharedUi.createRoomAccessSelector.onlyMemberOfParentSpaceCanJoin'),
          },
        ]
      : []),
    {
      access: CreateRoomAccess.Public,
      icon: Icons.HashGlobe,
      label: t('sharedUi.createRoomAccessSelector.public'),
      hint: t('sharedUi.createRoomAccessSelector.anyoneWithTheAddressCanJoin'),
    },
  ];

  return (
    <Box direction="Column" gap="100" role="radiogroup">
      {options.map((option, index) => {
        const selected = option.access === value;
        const Marker = selected ? IconCircleDot : IconCircle;
        return (
          // eslint-disable-next-line mindroom/no-raw-button -- The Soft recipe paints the wrapping icon-and-hint row directly on its roving radio stop.
          <button
            key={option.access}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            disabled={disabled}
            className={classNames(
              kitButton({ tone: selected ? 'primary' : 'neutral', size: 'md', fill: 'Soft' }),
              css.Option
            )}
            onClick={() => onSelect(option.access)}
            onKeyDown={(event) => {
              if (event.altKey || event.ctrlKey || event.metaKey || isComposingKey(event)) return;
              const { key } = event;
              const step =
                key === 'ArrowDown' || key === 'ArrowRight'
                  ? 1
                  : key === 'ArrowUp' || key === 'ArrowLeft'
                    ? -1
                    : 0;
              if (!step) return;
              event.preventDefault();
              event.stopPropagation();
              const next = (index + step + options.length) % options.length;
              onSelect(options[next]!.access);
              event.currentTarget.parentElement
                ?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
                [next]?.focus();
            }}
          >
            <Marker size={14} aria-hidden />
            <Icon size="200" src={option.icon} filled={selected} />
            <Box as="span" grow="Yes" direction="Column" gap="100">
              <Text as="span" size="H6">
                {option.label}
              </Text>
              <Text as="span" size="T300" priority="300">
                {option.hint}
              </Text>
            </Box>
          </button>
        );
      })}
    </Box>
  );
}
