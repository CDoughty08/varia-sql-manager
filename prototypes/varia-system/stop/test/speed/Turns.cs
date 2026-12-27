/// <summary>Loops that do next to nothing, so that the check is most of the cost.</summary>
public static class Turns
{
    public static ulong Numbers(int count)
    {
        ulong value = 1;
        for (int turn = 0; turn < count; turn++) value = value * 6364136223846793005 + 1442695040888963407;
        return value;
    }

    public static long Add(int[] numbers)
    {
        long sum = 0;
        foreach (int number in numbers) sum += number;
        return sum;
    }

    public static int Finally(int count)
    {
        int ended = 0;
        for (int turn = 0; turn < count; turn++)
        {
            try { ended++; }
            finally { ended--; }
        }
        return ended;
    }
}
