import { formatDoctor, runDoctor, type DoctorDeps } from '../doctor.js';
import type { Lang } from '../i18n.js';
import { optionString, type Io } from './io.js';

export async function runDoctorCli(
  options: Record<string, string | true>,
  lang: Lang,
  io: Io,
  deps?: Partial<DoctorDeps>,
): Promise<number> {
  const accountId = optionString(options, 'account');
  const steps = await runDoctor({ ...(accountId ? { accountId } : {}), lang }, deps);
  io.out(formatDoctor(steps, lang));
  return steps.some((s) => s.status === 'fail') ? 1 : 0;
}
