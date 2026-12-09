import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { AGENT_TASK_KINDS } from '../../../core/enums';
import { MAX_ATTACHED_DOCUMENTS } from '../../documents/document-extraction';

/**
 * The longest prompt a task accepts. Raised from 32,000 because people paste
 * whole specifications and long error output into the composer. About 25k
 * tokens: it fits the models in use with room left for the conversation,
 * tools and answer. Longer material belongs in an attached document, which
 * takes up to 10 MiB. The JSON body limit in `main.ts` is sized to carry it.
 */
export const TASK_PROMPT_MAX_CHARS = 100_000;

export class CreateTaskDto {
  @IsString()
  @IsNotEmpty({ message: 'A prompt is required' })
  @MinLength(10, { message: 'Describe the change in at least 10 characters' })
  @MaxLength(TASK_PROMPT_MAX_CHARS, {
    message:
      `A prompt can be at most ${TASK_PROMPT_MAX_CHARS.toLocaleString('en-GB')} characters. ` +
      'Attach longer material as a document instead.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  prompt!: string;

  /**
   * Which product shape this task is (ADR-029). Omitted, the service defaults to
   * `change`; a `chat` task answers a question in natural language instead of
   * producing a reviewed change.
   */
  @IsOptional()
  @IsIn(AGENT_TASK_KINDS, { message: `kind must be one of: ${AGENT_TASK_KINDS.join(', ')}` })
  kind?: 'change' | 'chat';

  /**
   * Existing session to attach the task to. Omitted for the first task, which
   * opens a session.
   */
  @IsOptional()
  @IsUUID()
  sessionId?: string;

  /**
   * The environment to work against (ADR-021). Omitted, the project's default
   * target is used - which is never a production environment.
   */
  @IsOptional()
  @IsUUID()
  environmentId?: string;

  /**
   * Documents already uploaded to the project, attached to this task (ADR-030).
   * The workflow passes each one's text to the model as a prompt part; they are
   * never concatenated into `prompt`. Cap keeps the prompt bounded.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_ATTACHED_DOCUMENTS, {
    message: `At most ${MAX_ATTACHED_DOCUMENTS} documents can be attached to one task`,
  })
  @IsUUID('4', { each: true })
  documentIds?: string[];
}

export class CancelTaskDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
