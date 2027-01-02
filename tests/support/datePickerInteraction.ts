import assert from 'node:assert/strict';
import { act } from 'react';

/** Select a date through the accessible DatePicker controls in a mounted test DOM. */
export async function chooseCalendarDate(host: ParentNode, id: string, date: string) {
  const input = host.querySelector<HTMLInputElement>(`#${id}`);
  assert.ok(input, `DatePicker #${id} is rendered`);
  const trigger = input.closest('.cw-date-picker')?.querySelector<HTMLButtonElement>('.cw-date-picker-trigger');
  assert.ok(trigger, `DatePicker #${id} has its calendar trigger`);
  await act(async () => trigger.click());
  let dialog = host.querySelector<HTMLElement>(`#${id}-calendar`);
  assert.ok(dialog, `DatePicker #${id} opens its popup`);
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const yearInput = dialog.querySelector<HTMLInputElement>('input[aria-label="Jump to year"]');
  const monthSelect = dialog.querySelector<HTMLSelectElement>('select[aria-label="Jump to month"]');
  assert.ok(yearInput && monthSelect, 'calendar exposes direct month and year navigation');
  if (Number(yearInput.value) !== year) {
    await act(async () => {
      const propsKey = Object.keys(yearInput).find(key => key.startsWith('__reactProps$'));
      const props = propsKey ? (yearInput as unknown as Record<string, any>)[propsKey] : undefined;
      assert.ok(props?.onChange && props?.onBlur, 'year input has React change and blur handlers');
      props.onChange({ target: { value: String(year) } });
    });
    await act(async () => {
      const propsKey = Object.keys(yearInput).find(key => key.startsWith('__reactProps$'));
      const props = propsKey ? (yearInput as unknown as Record<string, any>)[propsKey] : undefined;
      assert.ok(props?.onBlur, 'year input has a React blur handler');
      props.onBlur({ target: yearInput, currentTarget: yearInput });
    });
  }
  if (Number(monthSelect.value) !== month) {
    await act(async () => {
      const propsKey = Object.keys(monthSelect).find(key => key.startsWith('__reactProps$'));
      const props = propsKey ? (monthSelect as unknown as Record<string, any>)[propsKey] : undefined;
      assert.ok(props?.onChange, 'month select has a React change handler');
      props.onChange({ target: { value: String(month) } });
    });
  }
  dialog = host.querySelector<HTMLElement>(`#${id}-calendar`)!;
  const day = dialog.querySelector<HTMLButtonElement>(`[data-date="${date}"]`);
  assert.ok(day && !day.disabled, `calendar exposes enabled date ${date}; currently ${dialog.querySelector('[role="grid"]')?.getAttribute('aria-label')}`);
  await act(async () => day.click());
  assert.equal(host.querySelector(`#${id}-calendar`), null, 'choosing a date closes the popup');
}
