import('./card.js').then((mod) => {
  if (mod && typeof mod.mountContextCard === 'function') {
    mod.mountContextCard();
  }
});
