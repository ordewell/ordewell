import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { TraceSettings } from '../TraceSettings';

it('keeps a path being typed while the port edited before it is saved', () => {
  const onChange = vi.fn();
  const { rerender } = render(<TraceSettings value="otlp" onChange={onChange} />);
  const port = screen.getByRole('textbox', { name: 'Port' });
  fireEvent.change(port, { target: { value: '6006' } });
  fireEvent.blur(port);
  const saved = onChange.mock.calls[0][0];
  fireEvent.change(screen.getByRole('textbox', { name: 'Path' }), { target: { value: '/coll' } });
  rerender(<TraceSettings value={saved} onChange={onChange} />);
  const path = screen.getByRole('textbox', { name: 'Path' });
  expect(path).toHaveValue('/coll');
  fireEvent.blur(path);
  expect(onChange).toHaveBeenLastCalledWith('{"traces":{"port":6006,"path":"/coll"}}');
  rerender(<TraceSettings value="otlp" onChange={onChange} />);
  expect(screen.getByRole('textbox', { name: 'Port' })).toHaveValue('4318');
});
