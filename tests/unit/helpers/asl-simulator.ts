/**
 * A tiny Amazon States Language interpreter for the subset the BookingSaga uses
 * (Pass, Task, Choice, Wait, Succeed, Fail; JSONata; Assign; Retry; Catch).
 *
 * It runs the REAL synthesized definition, evaluating every JSONata expression with the
 * `jsonata` library, while Task results are mocked per state name. This lets unit tests
 * walk every saga path (happy, sold out, conflict retry, decline, timeout, expired hold,
 * confirm failure...) without AWS. It is a test tool, not a full ASL implementation.
 */
import jsonata from 'jsonata';
import type { AslDefinition, AslState } from './synth';

export class TaskFailure extends Error {
  constructor(
    public readonly error: string,
    public readonly causeText = '',
  ) {
    super(error);
  }
}

export type TaskMock = (args: unknown, attempt: number) => unknown;

export interface SimulationResult {
  status: 'SUCCEEDED' | 'FAILED';
  path: string[];
  vars: Record<string, unknown>;
  calls: Record<string, unknown[]>;
  waits: number[];
  error?: string;
}

const EXPR = /^\s*\{%([\s\S]*)%\}\s*$/;

async function evaluate(value: unknown, bindings: Record<string, unknown>): Promise<unknown> {
  if (typeof value === 'string') {
    const m = EXPR.exec(value);
    if (!m) return value;
    const result: unknown = await jsonata(m[1]!).evaluate({}, bindings);
    // Normalise JSONata sequences into plain JSON (as Step Functions does).
    return result === undefined ? undefined : (JSON.parse(JSON.stringify(result)) as unknown);
  }
  if (Array.isArray(value)) return Promise.all(value.map((v) => evaluate(v, bindings)));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = await evaluate(v, bindings);
    return out;
  }
  return value;
}

function matches(errorEquals: string[], error: string): boolean {
  return errorEquals.includes(error) || errorEquals.includes('States.ALL');
}

export async function simulate(
  def: AslDefinition,
  input: unknown,
  mocks: Record<string, TaskMock>,
  maxSteps = 500,
): Promise<SimulationResult> {
  const vars: Record<string, unknown> = {};
  const path: string[] = [];
  const calls: Record<string, unknown[]> = {};
  const waits: number[] = [];
  const context = { Execution: { Id: 'arn:aws:states:ap-south-1:123:execution:saga:test' } };
  let name = def.StartAt;
  let stateInput = input;

  const bind = (states: Record<string, unknown>): Record<string, unknown> => ({
    ...vars,
    states: { input: stateInput, context, ...states },
    parse: (s: string) => JSON.parse(s) as unknown,
  });
  const assign = async (
    a: Record<string, unknown> | undefined,
    states: Record<string, unknown>,
  ) => {
    if (!a) return;
    const evaluated = (await evaluate(a, bind(states))) as Record<string, unknown>;
    Object.assign(vars, evaluated);
  };

  for (let step = 0; step < maxSteps; step++) {
    const state: AslState | undefined = def.States[name];
    if (!state) throw new Error(`Unknown state ${name}`);
    path.push(name);
    let next: string | undefined = state.Next;
    let output: unknown = stateInput;

    switch (state.Type) {
      case 'Pass': {
        output = state.Output !== undefined ? await evaluate(state.Output, bind({})) : stateInput;
        await assign(state.Assign, {});
        break;
      }
      case 'Wait': {
        waits.push(Number(await evaluate(state.Seconds, bind({}))));
        await assign(state.Assign, {});
        break;
      }
      case 'Choice': {
        next = state.Default;
        for (const choice of state.Choices ?? []) {
          if ((await evaluate(choice.Condition, bind({}))) === true) {
            next = choice.Next;
            await assign(choice.Assign, {});
            break;
          }
        }
        if (!next)
          return { status: 'FAILED', path, vars, calls, waits, error: 'States.NoChoiceMatched' };
        break;
      }
      case 'Succeed':
        return { status: 'SUCCEEDED', path, vars, calls, waits };
      case 'Fail':
        return { status: 'FAILED', path, vars, calls, waits, error: state.Error };
      case 'Task': {
        const mock = mocks[name];
        if (!mock) throw new Error(`No mock for task state "${name}"`);
        const args = await evaluate(state.Arguments, bind({}));
        const retriesUsed = new Map<number, number>();
        let attempt = 0;
        let caught = false;
        for (;;) {
          (calls[name] ??= []).push(args);
          try {
            const result = await mock(args, attempt);
            output =
              state.Output !== undefined ? await evaluate(state.Output, bind({ result })) : result;
            await assign(state.Assign, { result });
            break;
          } catch (err) {
            if (!(err instanceof TaskFailure)) throw err;
            attempt++;
            const retryIndex = (state.Retry ?? []).findIndex((r) =>
              matches(r.ErrorEquals, err.error),
            );
            const retrier = retryIndex >= 0 ? state.Retry![retryIndex]! : undefined;
            const used = retriesUsed.get(retryIndex) ?? 0;
            if (retrier && used < (retrier.MaxAttempts ?? 3)) {
              retriesUsed.set(retryIndex, used + 1);
              continue;
            }
            const catcher = (state.Catch ?? []).find((c) => matches(c.ErrorEquals, err.error));
            if (!catcher) {
              return { status: 'FAILED', path, vars, calls, waits, error: err.error };
            }
            const errorOutput = { Error: err.error, Cause: err.causeText };
            output =
              catcher.Output !== undefined
                ? await evaluate(catcher.Output, bind({ errorOutput }))
                : errorOutput;
            await assign(catcher.Assign, { errorOutput });
            next = catcher.Next;
            caught = true;
            break;
          }
        }
        void caught;
        break;
      }
      default:
        throw new Error(`Unsupported state type ${state.Type}`);
    }

    if (state.End) return { status: 'SUCCEEDED', path, vars, calls, waits };
    if (!next) throw new Error(`State ${name} has no Next`);
    name = next;
    stateInput = output;
  }
  throw new Error('Simulation exceeded maxSteps (infinite loop?)');
}
