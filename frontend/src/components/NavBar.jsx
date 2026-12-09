// User accounts and My Stats were cut from Phase III so the required service
// split and integrations came first; the navbar only shows what works.
export default function NavBar() {
  return (
    <header className="navbar">
      <div className="navbar-inner">
        <a className="brand" href="#top">
          <img src="/mine.svg" alt="" width="26" height="26" />
          MineMentor
        </a>

        <nav className="nav-links" aria-label="Main">
          <a href="#top" aria-current="page">Play</a>
          <a href="#leaderboard">Leaderboard</a>
        </nav>
      </div>
    </header>
  );
}
