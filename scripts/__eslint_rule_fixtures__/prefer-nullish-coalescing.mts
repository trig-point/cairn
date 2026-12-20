function selectCount(nullableCount: number | undefined): number {
  return nullableCount || 1;
}

console.log(selectCount(undefined));
