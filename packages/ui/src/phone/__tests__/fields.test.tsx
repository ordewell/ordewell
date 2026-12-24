import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SwitchField } from '../fields';

describe('a switch on the phone', () => {
  const style = document.createElement('style');
  afterEach(() => { style.remove(); });

  // WebKit's switch follows a finger dragged over it, so a scroll that began on one turned it.
  it('is turned by a tap on its row, and takes no touch of its own', () => {
    style.textContent = readFileSync(join(__dirname, '../phone.css'), 'utf8');
    document.head.append(style);
    const onChange = vi.fn();
    render(<SwitchField label="Autorun" checked={false} onChange={onChange} />);
    const input = screen.getByRole('switch', { name: 'Autorun' });
    expect(getComputedStyle(input).pointerEvents).toBe('none');
    fireEvent.click(screen.getByText('Autorun'));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
  });
});
