import type { Metadata } from 'next';
import Link from 'next/link';
import { Desktop } from '@/components/desktop';
import { site } from '@/lib/site';

export const metadata: Metadata = { alternates: { canonical: '/' } };

const layers = [
  {
    name: 'Conversations',
    text: 'The chats you choose to save. Saving one again adds only the new messages.',
  },
  {
    name: 'Memories',
    text: 'Decisions, constraints, and tasks, found with fixed text rules. Each one links back to where it came from.',
  },
  {
    name: 'Handoffs',
    text: 'Where an agent stopped and what comes next, so another tool can carry on.',
  },
  {
    name: 'Pinned constraints',
    text: 'The rules every agent reads first. Only you can add, change, or remove them.',
  },
];

export default function Home() {
  return (
    <main id="content" className="home">
      <section className="sky">
        <div className="hero">
          <h1>One memory for all your AI tools</h1>
          <p>
            Save a decision in ChatGPT, Claude, or Gemini, and your coding agent already knows it. Everything stays on
            your computer.
          </p>
          <div className="cta">
            <Link className="button" href="/docs/getting-started">
              Get started
            </Link>
            <a className="button quiet" href={site.repo}>
              View on GitHub
            </a>
          </div>
        </div>
        <Desktop />
      </section>

      <section className="ground">
        <div className="ground-head">
          <h2>It all lands in one file</h2>
          <p>
            <code>~/.foxhole-ctx/context.db</code> is an ordinary SQLite database. There is no account and no server to
            trust. Open it, back it up, or delete it.
          </p>
        </div>
        <dl className="layers">
          {layers.map(({ name, text }) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{text}</dd>
            </div>
          ))}
        </dl>
        <div className="guard">
          <h2>Kept away from everyone else</h2>
          <ul>
            <li>
              <strong>Websites can&rsquo;t reach it.</strong> The daemon listens on your machine only and rejects
              unknown hosts, origins, and tokens.
            </li>
            <li>
              <strong>Secrets are removed first.</strong> Known key and password formats are replaced before anything is
              saved or indexed.
            </li>
            <li>
              <strong>Agents can&rsquo;t overrule you.</strong> They can suggest memories, but not pin them or change
              pinned ones.
            </li>
          </ul>
          <p>
            No tool like this is airtight. <Link href="/docs/security#limits">Read the limits</Link> before you rely on
            it.
          </p>
        </div>
      </section>
    </main>
  );
}
