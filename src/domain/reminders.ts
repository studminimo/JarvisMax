import { EMPTY_BOARD, addTask, isRecurrence, type BoardTask } from "./board";
import { notificationKey, type NotificationKind } from "./notifications/key";
import { err, ok, type Result } from "./result";
import { addDays, instantStamp, parseClock, parseDateKey, zonedInstant } from "./time";

export { isDuePush, PUSH_GRACE_MS } from "../../supabase/functions/reminders/due";

export const NOTIFICATION_PROFILES = ["normal", "intensive", "focus", "rest", "custom"] as const;

export type NotificationProfile = (typeof NOTIFICATION_PROFILES)[number];

export const REMINDER_HORIZON_HOURS = 48;
export const REMINDER_LIMIT = 64;

export type PlannedReminder = {
  key: string;
  taskId: string;
  kind: NotificationKind;
  fireAt: string;
  title: string;
};

const REMINDER_OFFSETS: readonly { kind: NotificationKind; minutes: number }[] = [
  { kind: "anticipatory", minutes: -60 },
  { kind: "preparation", minutes: -15 },
  { kind: "primary", minutes: 0 },
];

export function extraReminderLabel(minutes: number): string {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "1 h avant" : `${hours} h avant`;
  }
  return `${minutes} min avant`;
}

export function parseExtraReminder(text: string): Result<number> {
  const clean = text.trim().toLowerCase().replace(/\s+/g, "");
  const hours = /^(\d{1,2})(?:h|heure|heures)$/.exec(clean);
  const minutes = /^(\d{1,4})(?:min|minute|minutes)$/.exec(clean);
  const amount = hours ? Number(hours[1]) * 60 : minutes ? Number(minutes[1]) : null;
  if (amount === null || amount < 1 || amount > 1440) {
    return err("Écris par exemple 2 h ou 30 min.");
  }
  if (amount === 15 || amount === 60) {
    return err("Ce rappel est déjà prévu.");
  }
  return ok(amount);
}

export function withExtraReminder(current: readonly number[], minutes: number): Result<readonly number[]> {
  if (current.includes(minutes)) {
    return err("Ce rappel est déjà ajouté.");
  }
  if (current.length >= 4) {
    return err("Quatre rappels supplémentaires maximum.");
  }
  return ok([...current, minutes].sort((left, right) => right - left));
}

export function withoutExtraReminder(current: readonly number[], minutes: number): readonly number[] {
  return current.filter((item) => item !== minutes);
}

export function isNotificationProfile(value: string): value is NotificationProfile {
  return (NOTIFICATION_PROFILES as readonly string[]).includes(value);
}

export function taskFromRow(row: unknown): Result<BoardTask> {
  if (!row || typeof row !== "object") {
    return err("Tâche illisible");
  }
  const record = row as Record<string, unknown>;
  const id = record.id;
  const title = record.title;
  const dateKey = record.date_key;
  const dueTime = record.due_time;
  const done = record.done;
  const priority = record.priority;
  const context = record.context;
  const recurrence = record.recurrence;
  const ignored = record.ignored_on;
  if (typeof id !== "string" || typeof title !== "string" || typeof dateKey !== "string") {
    return err("Tâche illisible");
  }
  if (typeof done !== "boolean" || typeof priority !== "boolean" || typeof context !== "string") {
    return err("Tâche illisible");
  }
  if (typeof recurrence !== "string" || !isRecurrence(recurrence)) {
    return err("Tâche illisible");
  }
  if (dueTime !== null && typeof dueTime !== "string") {
    return err("Tâche illisible");
  }
  let ignoredOn: string | null = null;
  if (ignored !== null && ignored !== undefined) {
    if (typeof ignored !== "string") {
      return err("Tâche illisible");
    }
    try {
      parseDateKey(ignored);
    } catch {
      return err("Tâche illisible");
    }
    ignoredOn = ignored;
  }
  const clock = dueTime === null ? null : parseClock(dueTime);
  if (dueTime !== null && !clock) {
    return err("Tâche illisible");
  }
  const created = addTask(EMPTY_BOARD, {
    id,
    title,
    dateKey,
    priority,
    dueTime: clock,
    context,
    recurrence,
  });
  if (!created.ok) {
    return err("Tâche illisible");
  }
  const extraReminders = readExtraReminders(record.extra_reminders);
  if (!extraReminders) {
    return err("Tâche illisible");
  }
  return ok({ ...created.value.tasks[0], done, ignoredOn, extraReminders });
}

function readExtraReminders(value: unknown): readonly number[] | null {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 4) {
    return null;
  }
  const seen = new Set<number>();
  for (const item of value) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > 1440 || item === 15 || item === 60) {
      return null;
    }
    seen.add(item);
  }
  return [...seen].sort((left, right) => right - left);
}

function shiftClock(clock: string, minutes: number): { dateOffset: number; clock: string } | null {
  const parsed = parseClock(clock);
  if (!parsed) {
    return null;
  }
  const [hour, minute] = parsed.split(":").map(Number);
  const total = hour * 60 + minute + minutes;
  const dateOffset = Math.floor(total / 1440);
  const within = ((total % 1440) + 1440) % 1440;
  return {
    dateOffset,
    clock: `${String(Math.floor(within / 60)).padStart(2, "0")}:${String(within % 60).padStart(2, "0")}`,
  };
}

export function planReminders(input: {
  tasks: readonly BoardTask[];
  now: Date;
  timeZone: string;
  horizonHours?: number;
  limit?: number;
}): PlannedReminder[] {
  const horizon = (input.horizonHours ?? REMINDER_HORIZON_HOURS) * 60 * 60 * 1000;
  const limit = input.limit ?? REMINDER_LIMIT;
  const start = input.now.getTime();
  const end = start + horizon;
  const planned: PlannedReminder[] = [];
  for (const task of input.tasks) {
    if (task.done || task.ignoredOn === task.dateKey) {
      continue;
    }
    const baseClock = task.dueTime;
    if (!baseClock) {
      continue;
    }
    const offsets = [
      ...REMINDER_OFFSETS,
      ...task.extraReminders.map((minutes) => ({ kind: "follow_up" as const, minutes: -minutes })),
    ].filter((offset, index, all) => all.findIndex((item) => item.minutes === offset.minutes) === index);
    for (const offset of offsets) {
      const shifted = shiftClock(baseClock, offset.minutes);
      if (!shifted) {
        continue;
      }
      let dateKey = task.dateKey;
      if (shifted.dateOffset !== 0) {
        dateKey = addDays(dateKey, shifted.dateOffset);
      }
      const fire = zonedInstant(dateKey, shifted.clock, input.timeZone);
      const at = fire.getTime();
      if (at <= start || at > end) {
        continue;
      }
      const stamp = instantStamp(fire);
      try {
        planned.push({
          key: notificationKey({
            entityType: "task",
            entityId: task.id,
            kind: offset.kind,
            fireAt: stamp,
          }),
          taskId: task.id,
          kind: offset.kind,
          fireAt: stamp,
          title: task.title,
        });
      } catch {
        continue;
      }
    }
  }
  return planned.sort((left, right) => left.fireAt.localeCompare(right.fireAt) || left.key.localeCompare(right.key)).slice(0, limit);
}
