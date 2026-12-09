import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateTaskDto, TASK_PROMPT_MAX_CHARS } from './task.dto';

/** The prompt length limit (raised from 32,000). */
describe('CreateTaskDto prompt length', () => {
  const errorsFor = async (prompt: string) =>
    (await validate(plainToInstance(CreateTaskDto, { prompt }))).flatMap((error) =>
      Object.values(error.constraints ?? {}),
    );

  it('accepts a prompt at the limit', async () => {
    expect(await errorsFor('a'.repeat(TASK_PROMPT_MAX_CHARS))).toEqual([]);
  });

  it('accepts what the old 32,000 limit refused', async () => {
    expect(await errorsFor('a'.repeat(32_001))).toEqual([]);
  });

  it('refuses one character more, saying what to do instead', async () => {
    const errors = await errorsFor('a'.repeat(TASK_PROMPT_MAX_CHARS + 1));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/at most 100,000 characters/);
    expect(errors[0]).toMatch(/document/);
  });
});
