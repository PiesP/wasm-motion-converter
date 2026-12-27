import { runWorkflowDecision } from './decision.ts';

process.exitCode = runWorkflowDecision(process.env, console);
