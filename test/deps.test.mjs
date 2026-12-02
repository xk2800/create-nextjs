import { test, expect } from 'bun:test';
import { isBreaking, addCommands } from '../src/deps.mjs';

test('breaking is a new major, or a new minor below 1.0', () => {
  const breaking = (installed, wanted) => isBreaking({ installed, wanted });
  expect(breaking('3.6.7', '4.0.0')).toBe(true);
  expect(breaking('1.7.14', '1.8.0')).toBe(false);
  expect(breaking('0.45.2', '0.45.4')).toBe(false);
  expect(breaking('0.45.2', '0.46.0')).toBe(true);
  expect(breaking('0.45.2', '1.0.0')).toBe(true);
  expect(breaking('0.0.1', '0.0.2')).toBe(true);
  expect(breaking('1.0.0-beta.2', '1.0.0')).toBe(false);
});

test('groups bun add by dev and exact pin', () => {
  expect(addCommands([
    { name: 'a', wanted: '1.0.0', dev: false, prefix: '^' },
    { name: 'b', wanted: '2.0.0', dev: false, prefix: '' },
    { name: 'c', wanted: '3.0.0', dev: true, prefix: '~' },
    { name: 'd', wanted: '4.0.0', dev: false, prefix: '^' },
  ])).toEqual([['add', 'a@^1.0.0', 'd@^4.0.0'], ['add', '--exact', 'b@2.0.0'], ['add', '-d', 'c@~3.0.0']]);
});
