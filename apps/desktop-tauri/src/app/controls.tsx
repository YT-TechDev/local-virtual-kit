import { ChevronDown, type LucideIcon } from "lucide-react";
import { useId, type ReactNode } from "react";

export function Field({
  label,
  children,
  desc,
}: {
  label: string;
  children: ReactNode;
  desc?: string;
}) {
  return (
    <div className="field">
      <div>
        <div className="field-label">{label}</div>
        {desc && <div className="muted small">{desc}</div>}
      </div>
      {children}
    </div>
  );
}

export function Select<T extends string>({
  label,
  value,
  onChange,
  options,
  disabled = false,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly (readonly [T, string])[];
  disabled?: boolean;
}) {
  return (
    <div className="select-wrap">
      <select
        aria-label={label}
        value={value}
        onChange={(event) => {
          const next = options.find(
            ([option]) => option === event.target.value,
          );
          if (next) onChange(next[0]);
        }}
        disabled={disabled}
      >
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
      <ChevronDown size={14} />
    </div>
  );
}

/** A text field whose invalid text stays as typed, with the reason below. */
export function TextInput({
  label,
  value,
  onChange,
  onBlur,
  inputMode,
  error,
  disabled = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  inputMode: "numeric" | "decimal";
  error: string | null;
  disabled?: boolean;
}) {
  const errorId = useId();
  return (
    <div className="text-input">
      <input
        type="text"
        inputMode={inputMode}
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        aria-invalid={error !== null}
        aria-describedby={error === null ? undefined : errorId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        disabled={disabled}
      />
      {error !== null && (
        <p className="field-error" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function Toggle({
  label,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={value}
      className={"toggle " + (value ? "on" : "")}
      disabled={disabled}
      onClick={() => onChange(!value)}
    >
      <span />
    </button>
  );
}

export function Panel({
  title,
  icon: Icon,
  children,
}: {
  title: string;
  icon?: LucideIcon;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      <h2 className="panel-title">
        {Icon && <Icon size={16} />} {title}
      </h2>
      <div className="panel-body">{children}</div>
    </section>
  );
}
