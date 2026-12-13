import { Select, type SelectOption, type SelectProps } from './Select';
import { Initials } from './Picker.css';

export type MemberOption = Omit<SelectOption, 'icon'> & {
  avatar?: SelectOption['icon'];
  initials?: string;
};
export type MemberPickerProps = Omit<SelectProps, 'options' | 'searchable'> & {
  members: readonly MemberOption[];
};

/** Accepts display data only. Callers own member lookups and avatar rendering. */
export function MemberPicker({ members, ...props }: MemberPickerProps) {
  const options = members.map(({ avatar, initials, ...option }) => ({
    ...option,
    icon: avatar ?? (
      <span className={Initials} aria-hidden>
        {initials ??
          option.label
            .trim()
            .split(/\s+/)
            .slice(0, 2)
            .map((word) => [...word][0])
            .join('')
            .toLocaleUpperCase()}
      </span>
    ),
  }));
  return <Select {...props} searchable options={options} />;
}
