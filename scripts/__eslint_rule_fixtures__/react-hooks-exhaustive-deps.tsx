interface FixtureProps {
  value: string;
}

declare function useEffect(effect: () => void, dependencies: readonly unknown[]): void;

export function ReactHooksExhaustiveDepsFixture({ value }: FixtureProps): null {
  useEffect(() => {
    console.log(value);
  }, []);

  return null;
}
