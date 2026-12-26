import type { ComponentProps } from 'react';
import { ResponseWorkspace } from '../ResponseWorkspace';

export type CoordinatorShellProps = ComponentProps<typeof ResponseWorkspace>;

/** Coordinator incident-response composition shell. */
export function CoordinatorShell(props: CoordinatorShellProps): JSX.Element {
  return <ResponseWorkspace {...props} />;
}
