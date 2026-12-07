import { describe, expect, it } from 'vitest';
import { describeMessage } from './messages';

describe('describeMessage', () => {
  it('masks before cutting the detail, even with plenty of blanks before the secret', () => {
    const d = describeMessage(`${'\n'.repeat(1190)}ghp_${'A'.repeat(36)}`);
    expect(d.detail).toBe('gh*_***');
  });

  it('a short message: masked, with its line breaks collapsed', () => {
    expect(describeMessage('Use\nGITHUB_TOKEN=ghp_0123456789abcdefghij please')).toMatchObject({ text: 'Message via Habblaud', detail: 'Use GITHUB_TOKEN=*** please' });
  });
});
