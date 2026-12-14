import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Dropdown, type DropdownOption } from '../src/components/Dropdown';

const SAMPLE_OPTIONS: DropdownOption<string>[] = [
  { value: 'sse', label: 'SSE Stream' },
  { value: 'ws', label: 'WebSocket', disabled: true },
  { value: 'poll', label: 'Long Polling' },
  { value: 'push', label: 'Web Push' },
];

describe('Accessible Dropdown', () => {
  it('supports keyboard navigation, skips disabled options, selects on Enter, and closes on Escape', () => {
    const onChange = vi.fn();
    render(
      <Dropdown
        label="Transport"
        options={SAMPLE_OPTIONS}
        defaultValue="sse"
        onChange={onChange}
      />,
    );

    const trigger = screen.getByRole('button', { name: /Transport/i });
    expect(trigger).toHaveAttribute('aria-haspopup', 'listbox');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    // Open with ArrowDown
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    const listbox = screen.getByRole('listbox');
    // Move down from index 0 ('SSE Stream') -> skips disabled index 1 ('WebSocket') -> lands on index 2 ('Long Polling')
    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    fireEvent.keyDown(listbox, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledWith('poll', SAMPLE_OPTIONS[2]);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveTextContent('Long Polling');

    // Reopen and close with Escape
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('virtualizes large option lists instead of rendering every DOM node', () => {
    const largeOptions: DropdownOption<string>[] = Array.from({ length: 200 }, (_, i) => ({
      value: `opt-${i}`,
      label: `Option ${i + 1}`,
    }));

    render(<Dropdown label="Clusters" options={largeOptions} />);
    fireEvent.click(screen.getByRole('button', { name: /Clusters/i }));

    const renderedOptions = screen.getAllByRole('option');
    expect(renderedOptions.length).toBeLessThan(30);
    expect(renderedOptions[0]).toHaveAttribute('aria-setsize', '200');
  });
});
