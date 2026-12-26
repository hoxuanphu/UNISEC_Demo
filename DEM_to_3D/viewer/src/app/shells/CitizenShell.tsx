import type { ComponentProps } from 'react';
import { CitizenWorkspace } from '../../features/access/CitizenWorkspace';

export type CitizenShellProps = ComponentProps<typeof CitizenWorkspace>;

/** Resident mobile/web reporting and guidance shell. */
export function CitizenShell(props: CitizenShellProps): JSX.Element {
  return (
    <div className="citizen-stage">
      <CitizenWorkspace {...props} />
    </div>
  );
}
