function calculateFixtureScore(fixtureFlags) {
  let fixtureScore = 0;
  if (fixtureFlags.firstFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.secondFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.thirdFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.fourthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.fifthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.sixthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.seventhFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.eighthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.ninthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.tenthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.eleventhFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.twelfthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.thirteenthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.fourteenthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.fifteenthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.sixteenthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.seventeenthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.eighteenthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.nineteenthFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.twentiethFlag) {
    fixtureScore += 1;
  }
  if (fixtureFlags.twentyFirstFlag) {
    fixtureScore += 1;
  }
  return fixtureScore;
}

console.log(
  calculateFixtureScore({
    firstFlag: true,
    secondFlag: false,
    thirdFlag: false,
    fourthFlag: false,
    fifthFlag: false,
    sixthFlag: false,
    seventhFlag: false,
    eighthFlag: false,
    ninthFlag: false,
    tenthFlag: false,
    eleventhFlag: false,
    twelfthFlag: false,
    thirteenthFlag: false,
    fourteenthFlag: false,
    fifteenthFlag: false,
    sixteenthFlag: false,
    seventeenthFlag: false,
    eighteenthFlag: false,
    nineteenthFlag: false,
    twentiethFlag: false,
    twentyFirstFlag: false,
  }),
);
