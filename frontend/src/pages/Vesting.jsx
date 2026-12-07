import React from 'react';
import VestingBoingContent from '../components/VestingBoingContent';
import BoingOnlyGate from '../components/BoingOnlyGate';

/** Vesting: native vesting schedules for the connected account; claim via Boing Express. */
const Vesting = () => (
  <BoingOnlyGate>
    <VestingBoingContent />
  </BoingOnlyGate>
);

export default Vesting;
