import {type ReactNode} from 'react';

type Props = {
  title: string;
  titleId?: string;
  description?: string;
  icon?: ReactNode;
  className?: string;
  children?: ReactNode;
};

/** One title and action rhythm, without imposing a width on a canvas or table. */
export function WorkspaceHeading({title, titleId, description, icon, className = '', children}: Props) {
  return <header className={'workspace-heading ' + className}>
    <div className="workspace-heading-copy">
      <h1 id={titleId}>{icon}<span dir="auto">{title}</span></h1>
      {description && <p>{description}</p>}
    </div>
    {children}
  </header>;
}
