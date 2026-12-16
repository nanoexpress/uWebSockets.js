/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at

 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/* SQLite, with what its API does not tell or tells slowly (Connection.h) */
#include "sqlite3.c"

/* sqlite3_column_value() without its checks: of a statement on a row, a column that it has. Only to be read */
sqlite3_value *getColumn(sqlite3_stmt *stmt, int column) {
    return &((Vdbe *) stmt)->pResultRow[column];
}

/* A number of the schemas that statements are compiled for: another one after each change that this connection made or has
 * read. sqlite3_expired() leaves out what only adds to them */
unsigned int getSchemaNumber(sqlite3 *db) {
    unsigned int number = db->nDb;
    for (int i = 0; i < db->nDb; i++) {
        const Schema *schema = db->aDb[i].pSchema;
        if (schema) number = (number * 31 + schema->iGeneration) * 31 + schema->schema_cookie;
    }
    return number;
}

/* Takes the value of a parameter out of a statement, the first one is 0. Null for NULL */
sqlite3_value *takeParameter(sqlite3_stmt *stmt, int index) {
    Mem *parameter = &((Vdbe *) stmt)->aVar[index];
    sqlite3_value *value = parameter->flags & MEM_Null ? 0 : sqlite3ValueNew(parameter->db);
    if (value) sqlite3VdbeMemMove(value, parameter);
    return value;
}
