using System;
using System.Collections.Generic;

namespace System.Linq;

/// <summary>Represents a collection of objects that have a common key.</summary>
public interface IGrouping<out TKey, out TElement> : IEnumerable<TElement>
{
    TKey Key { get; }
}

/// <summary>Represents a sorted sequence.</summary>
public interface IOrderedEnumerable<out TElement> : IEnumerable<TElement>
{
}

/// <summary>Provides a set of static methods for querying objects that implement IEnumerable&lt;T&gt;.</summary>
public static class Enumerable
{
    /// <summary>Filters a sequence of values based on a predicate.</summary>
    public static IEnumerable<TSource> Where<TSource>(this IEnumerable<TSource> source, Func<TSource, bool> predicate) => source;
    /// <summary>Projects each element of a sequence into a new form.</summary>
    public static IEnumerable<TResult> Select<TSource, TResult>(this IEnumerable<TSource> source, Func<TSource, TResult> selector) => default!;
    /// <summary>Projects each element of a sequence to an IEnumerable&lt;T&gt; and flattens the resulting sequences into one sequence.</summary>
    public static IEnumerable<TResult> SelectMany<TSource, TResult>(this IEnumerable<TSource> source, Func<TSource, IEnumerable<TResult>> selector) => default!;
    /// <summary>Returns the first element of a sequence.</summary>
    public static TSource First<TSource>(this IEnumerable<TSource> source, Func<TSource, bool>? predicate = null) => default!;
    /// <summary>Returns the first element of a sequence, or a default value if no element is found.</summary>
    public static TSource? FirstOrDefault<TSource>(this IEnumerable<TSource> source, Func<TSource, bool>? predicate = null) => default;
    /// <summary>Returns the only element of a sequence.</summary>
    public static TSource Single<TSource>(this IEnumerable<TSource> source, Func<TSource, bool>? predicate = null) => default!;
    /// <summary>Returns the only element of a sequence, or a default value if the sequence is empty.</summary>
    public static TSource? SingleOrDefault<TSource>(this IEnumerable<TSource> source, Func<TSource, bool>? predicate = null) => default;
    /// <summary>Determines whether any element of a sequence exists or satisfies a condition.</summary>
    public static bool Any<TSource>(this IEnumerable<TSource> source, Func<TSource, bool>? predicate = null) => false;
    /// <summary>Determines whether all elements of a sequence satisfy a condition.</summary>
    public static bool All<TSource>(this IEnumerable<TSource> source, Func<TSource, bool> predicate) => false;
    /// <summary>Returns the number of elements in a sequence.</summary>
    public static int Count<TSource>(this IEnumerable<TSource> source, Func<TSource, bool>? predicate = null) => 0;
    /// <summary>Creates a List&lt;T&gt; from an IEnumerable&lt;T&gt;.</summary>
    public static List<TSource> ToList<TSource>(this IEnumerable<TSource> source) => new();
    /// <summary>Creates an array from an IEnumerable&lt;T&gt;.</summary>
    public static TSource[] ToArray<TSource>(this IEnumerable<TSource> source) => Array.Empty<TSource>();
    /// <summary>Sorts the elements of a sequence in ascending order according to a key.</summary>
    public static IOrderedEnumerable<TSource> OrderBy<TSource, TKey>(this IEnumerable<TSource> source, Func<TSource, TKey> keySelector) => default!;
    /// <summary>Sorts the elements of a sequence in descending order according to a key.</summary>
    public static IOrderedEnumerable<TSource> OrderByDescending<TSource, TKey>(this IEnumerable<TSource> source, Func<TSource, TKey> keySelector) => default!;
    /// <summary>Performs a subsequent ordering of the elements in a sequence in ascending order.</summary>
    public static IOrderedEnumerable<TSource> ThenBy<TSource, TKey>(this IOrderedEnumerable<TSource> source, Func<TSource, TKey> keySelector) => source;
    /// <summary>Performs a subsequent ordering of the elements in a sequence in descending order.</summary>
    public static IOrderedEnumerable<TSource> ThenByDescending<TSource, TKey>(this IOrderedEnumerable<TSource> source, Func<TSource, TKey> keySelector) => source;
    /// <summary>Groups the elements of a sequence according to a specified key selector function.</summary>
    public static IEnumerable<IGrouping<TKey, TSource>> GroupBy<TSource, TKey>(this IEnumerable<TSource> source, Func<TSource, TKey> keySelector) => default!;
    /// <summary>Returns the last element of a sequence.</summary>
    public static TSource Last<TSource>(this IEnumerable<TSource> source, Func<TSource, bool>? predicate = null) => default!;
    /// <summary>Returns the last element of a sequence, or a default value if the sequence contains no elements.</summary>
    public static TSource? LastOrDefault<TSource>(this IEnumerable<TSource> source, Func<TSource, bool>? predicate = null) => default;
    /// <summary>Creates a Dictionary&lt;TKey, TValue&gt; from an IEnumerable&lt;T&gt;.</summary>
    public static Dictionary<TKey, TSource> ToDictionary<TSource, TKey>(this IEnumerable<TSource> source, Func<TSource, TKey> keySelector) => new();
    /// <summary>Creates a HashSet&lt;T&gt; from an IEnumerable&lt;T&gt;.</summary>
    public static HashSet<TSource> ToHashSet<TSource>(this IEnumerable<TSource> source) => new();
    /// <summary>Casts the elements of an sequence to the specified type.</summary>
    public static IEnumerable<TResult> Cast<TResult>(this IEnumerable<object> source) => default!;
    /// <summary>Filters the elements of a sequence based on a specified type.</summary>
    public static IEnumerable<TResult> OfType<TResult>(this IEnumerable<object> source) => default!;
    /// <summary>Splits the elements of a sequence into chunks of size at most size.</summary>
    public static IEnumerable<TSource[]> Chunk<TSource>(this IEnumerable<TSource> source, int size) => default!;
    /// <summary>Returns distinct elements from a sequence.</summary>
    public static IEnumerable<TSource> Distinct<TSource>(this IEnumerable<TSource> source) => source;
    /// <summary>Returns distinct elements from a sequence according to a specified key selector function.</summary>
    public static IEnumerable<TSource> DistinctBy<TSource, TKey>(this IEnumerable<TSource> source, Func<TSource, TKey> keySelector) => source;
    /// <summary>Returns the maximum value in a generic sequence according to a specified key selector function.</summary>
    public static TSource? MaxBy<TSource, TKey>(this IEnumerable<TSource> source, Func<TSource, TKey> keySelector) => default;
    /// <summary>Returns the minimum value in a generic sequence according to a specified key selector function.</summary>
    public static TSource? MinBy<TSource, TKey>(this IEnumerable<TSource> source, Func<TSource, TKey> keySelector) => default;
    /// <summary>Returns a specified number of contiguous elements from the start of a sequence.</summary>
    public static IEnumerable<TSource> Take<TSource>(this IEnumerable<TSource> source, int count) => source;
    /// <summary>Returns elements from a sequence as long as a specified condition is true.</summary>
    public static IEnumerable<TSource> TakeWhile<TSource>(this IEnumerable<TSource> source, Func<TSource, bool> predicate) => source;
    /// <summary>Bypasses a specified number of elements in a sequence and then returns the remaining elements.</summary>
    public static IEnumerable<TSource> Skip<TSource>(this IEnumerable<TSource> source, int count) => source;
    /// <summary>Bypasses elements in a sequence as long as a specified condition is true.</summary>
    public static IEnumerable<TSource> SkipWhile<TSource>(this IEnumerable<TSource> source, Func<TSource, bool> predicate) => source;
    /// <summary>Concatenates two sequences.</summary>
    public static IEnumerable<TSource> Concat<TSource>(this IEnumerable<TSource> first, IEnumerable<TSource> second) => first;
    /// <summary>Returns an empty IEnumerable&lt;T&gt; that has the specified type argument.</summary>
    public static IEnumerable<TResult> Empty<TResult>() => Array.Empty<TResult>();
    /// <summary>Generates a sequence of integral numbers within a specified range.</summary>
    public static IEnumerable<int> Range(int start, int count) => Array.Empty<int>();
    /// <summary>Computes the sum of a sequence of numeric values.</summary>
    public static int Sum<TSource>(this IEnumerable<TSource> source, Func<TSource, int> selector) => 0;
}
