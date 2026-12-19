import {
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { MODEL_PROVIDER_IDS, COMBO_STRATEGIES, type ModelProviderId, type ComboStrategy } from '../../../core/enums';

/**
 * One provider row (ADR-023, extended to a list).
 *
 * `apiKey` is write-only. It is accepted here and never returned by any endpoint,
 * which is why there is no corresponding field on the response shape: the way to
 * guarantee a secret does not reach the frontend is for the response to have
 * nowhere to put one.
 */
export class AddModelProviderDto {
  @IsIn(MODEL_PROVIDER_IDS, {
    message: `providerId must be one of: ${MODEL_PROVIDER_IDS.join(', ')}`,
  })
  providerId!: ModelProviderId;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  model?: string;

  /**
   * Checked for shape only. Whether the URL is acceptable - https, or http on
   * localhost - is decided by the service, so there is one authority rather than
   * two that can disagree.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  baseUrl?: string;

  /**
   * Omit to store no key for a new row. Send one to seal it.
   */
  @IsOptional()
  @IsString()
  @MaxLength(8192)
  apiKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  label?: string;

  @IsOptional()
  @IsBoolean()
  structuredOutputs?: boolean;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

/** Same fields as `AddModelProviderDto`, all optional: unset fields keep their stored value. */
export class UpdateModelProviderDto {
  @IsOptional()
  @IsIn(MODEL_PROVIDER_IDS, {
    message: `providerId must be one of: ${MODEL_PROVIDER_IDS.join(', ')}`,
  })
  providerId?: ModelProviderId;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  model?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  baseUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8192)
  apiKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  label?: string;

  @IsOptional()
  @IsBoolean()
  structuredOutputs?: boolean;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

/** The new priority order, as row ids from first to last. */
export class ReorderModelProvidersDto {
  @IsArray()
  @IsUUID('4', { each: true })
  order!: string[];
}

/**
 * Asks a server-side fetch for the model names an endpoint serves.
 *
 * `apiKey` here is the same write-only rule as everywhere else: sent up to
 * authenticate the discovery call, never echoed back.
 */
export class DiscoverModelsDto {
  @IsString()
  @MaxLength(500)
  baseUrl!: string;

  @IsOptional()
  @IsString()
  @MaxLength(8192)
  apiKey?: string;
}

/**
 * The second half of a Claude sign-in: the code the person copied back.
 *
 * `codeInput` is what they pasted, so it is either `code#state` or a whole
 * callback URL; the service decides which. Capped, because it is attacker-shaped
 * text that is parsed.
 */
export class CompleteClaudeOAuthDto {
  @IsUUID()
  flowId!: string;

  @IsString()
  @IsNotEmpty({ message: 'Paste the code shown after signing in.' })
  @MaxLength(4096)
  codeInput!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  label?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  model?: string;
}

/**
 * The second half of a Codex sign-in. `codeInput` is the address the browser
 * ended on (it carries `?code=...&state=...`), or the code alone. Same shape and
 * limits as the Claude one, so it inherits them.
 */
export class CompleteCodexOAuthDto extends CompleteClaudeOAuthDto {}


// ---------------------------------------------------------------------------
// Combo DTOs
// ---------------------------------------------------------------------------

export class CreateComboDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsIn(COMBO_STRATEGIES as unknown as string[], {
    message: `strategy must be one of: ${(COMBO_STRATEGIES as unknown as string[]).join(', ')}`,
  })
  strategy!: ComboStrategy;

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  memberRowIds?: string[];
}

export class UpdateComboDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsIn(COMBO_STRATEGIES as unknown as string[])
  strategy?: ComboStrategy;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class AddComboMemberDto {
  @IsUUID()
  rowId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  modelId!: string;
}

export class RemoveComboMemberDto {
  @IsUUID()
  rowId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  modelId!: string;
}
